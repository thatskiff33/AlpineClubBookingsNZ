/**
 * Real-PostgreSQL proof of ALP-1102 (`INV-INT-054`, `INV-PAY-151`,
 * `INV-ADDPAY-069`): what a failed card refund's reversal invoice, resolved by
 * hand, means for the payment's other refunds. In dollars, through the real
 * failure recorder, "Paid another way" close, resolve route, officer's answer
 * and outbox, over a fake Xero.
 *
 * ONE PAYMENT: $50 and $30 refunded, each with its credit note. The $30 fails at
 * Stripe and the treasurer pays it by bank instead, which queues a reversal
 * invoice for the $30's note and a bank note. Xero refuses the reversal, and
 * someone voids the $50's note. The $30's note now covers part of the $50, so
 * an officer is shown $20. Each case ends with the cents in
 * Xero, which must come to the $80 paid back unless the officer said otherwise:
 *
 * - the reversal made by hand, its number given: the $30's note counts no more,
 *   and the whole $50 is asked about;
 * - none made: that note still stands in Xero, and only the $20 is owed one;
 * - resolved without saying: nothing can be answered until an officer says;
 * - an answer given at $20, then the number: an officer is asked again, and
 *   nothing is raised by itself.
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it; it owns and cleans its own `race-1102-`
 * fixtures. No Stripe or Xero call is made.
 */
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cardRefundVoidRaceFixture, type CardRefundVoidRaceFixture, type FixtureAnswer, type HandMadeInvoice } from "./support/card-refund-void-race-fixture";
import { raceSession } from "./support/race-session-double";

// The harness's one `@/lib/auth` double: the resolve route reads the officer's session from it.
vi.mock("@/lib/auth", async () => (await import("./support/race-session-double")).raceAuthDouble());

const FROZEN_AT = new Date("2026-07-01T00:00:00.000Z");
const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const P = "race-1102";
const OFFICER_ID = `${P}-officer`;
const REASON = "Checked in Xero";
const NONE_REASON = "The treasurer corrected it in the accounts";
const NOT_STATED = "resolved by hand without saying whether it was made in Xero";
const CHANGED = "This Xero operation changed while it was being resolved";
const BUSY = "This payment is being updated right now";

const NEW_NOTE: FixtureAnswer = { answer: "fresh-note" };
const NONE_NEEDED: FixtureAnswer = { answer: "none-needed", reason: NONE_REASON };

type Said = { reversalInvoiceNumber: string } | { noReversalInvoiceMade: true } | Record<string, never>;

let f: CardRefundVoidRaceFixture;

(RUN ? describe : describe.skip)(
  "a failed card refund's reversal invoice resolved by hand - real PostgreSQL (ALP-1102)",
  { timeout: 30_000 },
  () => {
    beforeAll(async () => {
      f = await cardRefundVoidRaceFixture(P, "Hand-resolved reversal");
      await removeOfficer();
      await f.create();
      await f.prisma.member.create({
        data: { id: OFFICER_ID, email: `${OFFICER_ID}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Resolve", lastName: "Reversal", role: "ADMIN", ageTier: "ADULT", canLogin: true },
      });
      await f.prisma.memberAccessRole.create({ data: { memberId: OFFICER_ID, role: "ADMIN" } });
    });

    beforeEach(async () => {
      // The race harness runs many suites in one file, and one before this leaves the clock half a second on.
      vi.setSystemTime(FROZEN_AT);
      await f.clear();
      await f.prisma.auditLog.deleteMany({ where: { memberId: OFFICER_ID } });
      raceSession.current = { user: { id: OFFICER_ID, role: "ADMIN", accessRoles: [{ role: "ADMIN" }], canLogin: true } };
    });

    afterEach(() => {
      raceSession.current = null;
    });

    afterAll(async () => {
      if (!f) return;
      await f.remove();
      await removeOfficer();
    });

    async function removeOfficer() {
      await f.prisma.auditLog.deleteMany({ where: { memberId: OFFICER_ID } });
      await f.prisma.memberAccessRole.deleteMany({ where: { memberId: OFFICER_ID } });
      await f.prisma.member.deleteMany({ where: { id: OFFICER_ID } });
    }

    /** The example, its reversal refused by Xero and its bank note made. Returns the reversal's row id. */
    async function failedThirtyBesideVoidedFifty(options?: { creditCents?: number }): Promise<string> {
      await f.cardPayment();
      if (options?.creditCents) await f.accountCredit(options.creditCents, { onTotal: true });
      await f.cardRefund(5_000);
      await f.note({ id: `${P}-n50`, cents: 5_000 });
      await f.cardRefund(3_000);
      await f.note({ id: `${P}-n30`, cents: 3_000 });
      const { reversal } = await f.failAndCloseRefund(2);
      expect(reversal).toMatchObject({ requestPayload: expect.objectContaining({ amountCents: 3_000 }) });
      await f.prisma.xeroSyncOperation.update({ where: { id: reversal!.id }, data: { status: "FAILED", lastErrorMessage: "Xero refused the invoice", completedAt: new Date() } });
      await f.runQueuedNotes();
      expect(f.made().map(({ cents }) => cents)).toEqual([3_000]);
      await f.inboundVoid(`${P}-n50`);
      return reversal!.id;
    }

    /** The officer's "Resolve by hand", through the real route, of the row as it stands or as they saw it at `opened`. */
    async function resolve(rowId: string, said: Said, opened?: string | null): Promise<{ status: number; text: string }> {
      const operationUpdatedAt = opened === undefined ? (await rowOf(rowId)).updatedAt.toISOString() : (opened ?? undefined);
      const { POST } = await import("@/app/api/admin/xero/operations/[id]/resolve/route");
      const request = new NextRequest(`http://localhost/api/admin/xero/operations/${rowId}/resolve`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ reason: REASON, operationUpdatedAt, ...said }),
      });
      const response = await f.withFakeXero(() => POST(request, { params: Promise.resolve({ id: rowId }) }));
      const body = (await response.json()) as { message?: string; error?: string };
      return { status: response.status, text: body.message ?? body.error ?? "" };
    }

    const thirtyMade = (overrides?: Partial<HandMadeInvoice>): Said => ({ reversalInvoiceNumber: f.invoiceMadeInXero({ id: `${P}-rev`, cents: 3_000, ...overrides }) });

    /** As every release before this one resolved it: marked, with nothing said of its invoice. */
    async function resolvedWithoutSaying(rowId: string) {
      const { claimResolvedInXeroMark } = await import("@/lib/xero-operation-resolve-guards");
      expect(await claimResolvedInXeroMark({ id: rowId, resolvedAt: new Date("2026-06-30T00:00:00.000Z"), reason: "Invoiced by hand", resolvedById: f.memberId })).toBe(true);
    }

    /** An hour on: an answer that rests on a resolve waits that long (`resolvedJustNow`). */
    const anHourLater = (rowId: string) => f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { manuallyResolvedAt: new Date("2026-06-30T00:00:00.000Z") } });

    const rowOf = (rowId: string) => f.prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id: rowId } });
    const reversalLinks = () => f.prisma.xeroObjectLink.findMany({ where: { localId: f.paymentId, role: "CARD_REFUND_REVERSAL_INVOICE" } });
    const audits = (rowId: string) => f.prisma.auditLog.findMany({ where: { targetId: rowId }, orderBy: { createdAt: "asc" }, select: { outcome: true, metadata: true } });

    /** The cents Xero ends with: its live refund notes less its live reversal invoices, as this payment records them. */
    async function xeroCents(): Promise<number> {
      const links = await f.prisma.xeroObjectLink.findMany({ where: { localId: f.paymentId, active: true, role: { in: ["REFUND_CREDIT_NOTE", "CARD_REFUND_REVERSAL_INVOICE"] } }, select: { role: true, metadata: true } });
      return links.reduce((sum, { role, metadata }) => sum + (role === "REFUND_CREDIT_NOTE" ? 1 : -1) * (metadata as { amountCents: number }).amountCents, 0);
    }

    /** What the nightly follow-up would do about the payment by itself: raise a note for whatever no officer holds. */
    async function raiseWhatNobodyHolds() {
      await f.enqueue(8_000);
      await f.runQueuedNotes();
    }

    const pick = (answer: FixtureAnswer["answer"], cents: number): FixtureAnswer =>
      answer === "recorded-in-xero" ? { answer, creditNoteNumber: f.noteMadeInXero(`${P}-hand`, cents) } : answer === "fresh-note" ? NEW_NOTE : NONE_NEEDED;

    describe.each([
      { title: "no account credit on the payment", creditCents: 0 },
      { title: "$100 of the payment returned as account credit", creditCents: 10_000 },
    ])("$title", ({ creditCents }) => {
      it.each([
        { answer: "fresh-note", endsWith: 8_000, made: [3_000, 5_000] },
        { answer: "recorded-in-xero", endsWith: 8_000, made: [3_000] },
        { answer: "none-needed", endsWith: 3_000, made: [3_000] },
      ] as const)("MUTATION: the reversal made by hand: the officer is asked about the whole refund, and $answer settles all of it", async ({ answer, endsWith, made }) => {
        const rowId = await failedThirtyBesideVoidedFifty({ creditCents });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);

        const said = await resolve(rowId, thirtyMade());
        expect(said).toMatchObject({ status: 200 });
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedReason: REASON, manuallyResolvedById: OFFICER_ID, xeroObjectId: `${P}-rev`, xeroObjectNumber: `INV-${P}-rev` });
        expect(await f.asked()).toEqual([expect.objectContaining({ creditNoteNumber: `CN-${P}-n50`, heldCents: 5_000 })]);
        await raiseWhatNobodyHolds();
        expect(f.made()).toHaveLength(1);

        expect(await f.answer(`${P}-n50`, pick(answer, 5_000))).toMatchObject({ amountCents: 5_000 });
        await f.runQueuedNotes();
        await raiseWhatNobodyHolds();
        expect(f.made().map(({ cents }) => cents)).toEqual(made);
        expect(await xeroCents()).toBe(endsWith);
        expect(await f.asked()).toEqual([]);
        expect(await f.missingNoteRow()).toBeNull();
      });

      it.each([
        { answer: "fresh-note", endsWith: 8_000, made: [3_000, 2_000] },
        { answer: "recorded-in-xero", endsWith: 8_000, made: [3_000] },
        { answer: "none-needed", endsWith: 6_000, made: [3_000] },
      ] as const)("MUTATION: no reversal was made: the failed refund's note still stands, so the officer is asked about the rest, and $answer settles it", async ({ answer, endsWith, made }) => {
        const rowId = await failedThirtyBesideVoidedFifty({ creditCents });
        expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedReason: REASON, xeroObjectId: null });
        await anHourLater(rowId);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);

        expect(await f.answer(`${P}-n50`, pick(answer, 2_000))).toMatchObject({ amountCents: 2_000 });
        await f.runQueuedNotes();
        await raiseWhatNobodyHolds();
        expect(f.made().map(({ cents }) => cents)).toEqual(made);
        expect(await xeroCents()).toBe(endsWith);
        expect(await f.asked()).toEqual([]);
        expect(await f.missingNoteRow()).toBeNull();
      });

      it("MUTATION: resolved without saying, a right $50 note is not refused as wrong: the officer is told to say first, and then it is taken", async () => {
        const rowId = await failedThirtyBesideVoidedFifty({ creditCents });
        await resolvedWithoutSaying(rowId);
        const picked = pick("recorded-in-xero", 5_000);
        for (const answer of [picked, NEW_NOTE, NONE_NEEDED]) {
          await expect(f.answer(`${P}-n50`, answer)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(NOT_STATED) });
        }
        expect((await f.linkOf(`${P}-n50`)).metadata).not.toHaveProperty("bankRefundVoid");

        // Said now, the row keeps who resolved it, when and why.
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedReason: "Invoiced by hand", manuallyResolvedAt: new Date("2026-06-30T00:00:00.000Z") });
        expect(await f.answer(`${P}-n50`, picked)).toMatchObject({ amountCents: 5_000 });
        await raiseWhatNobodyHolds();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000]);
        expect(await xeroCents()).toBe(8_000);
      });

      it.each([
        { answer: "fresh-note", endsWith: 8_000, made: [3_000, 5_000] },
        { answer: "recorded-in-xero", endsWith: 8_000, made: [3_000] },
        { answer: "none-needed", endsWith: 3_000, made: [3_000] },
      ] as const)('MUTATION: "None is needed" said of the smaller amount on an older release: the number asks again about the whole refund, raises nothing by itself, and $answer settles it', async ({ answer, endsWith, made }) => {
        const rowId = await failedThirtyBesideVoidedFifty({ creditCents });
        await resolvedWithoutSaying(rowId);
        await answeredNoneNeededAt(2_000);
        expect(await f.asked()).toEqual([]);

        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200, text: expect.stringContaining("needs an answer") });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, answeredBefore: { answer: "none-needed", reason: NONE_REASON } })]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000, awaitingOfficerCents: 5_000, cardNoteRaisableCents: 0 });
        await raiseWhatNobodyHolds();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000]);

        await f.answer(`${P}-n50`, pick(answer, 5_000));
        await f.runQueuedNotes();
        await raiseWhatNobodyHolds();
        expect(f.made().map(({ cents }) => cents)).toEqual(made);
        expect(await xeroCents()).toBe(endsWith);
      });
    });

    /** "None is needed" as an older release recorded it, which let it be said over an unstated reversal. */
    async function answeredNoneNeededAt(amountCents: number) {
      const link = await f.linkOf(`${P}-n50`);
      const marker = { outcome: "none-needed", at: "2026-06-30T00:00:00.000Z", memberId: f.memberId, note: NONE_REASON, amountCents };
      await f.prisma.xeroObjectLink.update({ where: { id: link.id }, data: { metadata: { ...(link.metadata as object), bankRefundVoid: marker } } });
    }

    describe("an answer taken while the reversal could still be retried", () => {
      it("MUTATION: a new $20 note was made; the number then asks about the other $30, never the $20 again, and it is $80 in Xero", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000, 2_000]);

        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200, text: expect.stringContaining("needs an answer") });
        await raiseWhatNobodyHolds();
        expect(f.made()).toHaveLength(2);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 3_000, answeredBefore: { answer: "fresh-note", reason: null } })]);

        await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000, 2_000, 3_000]);
        expect(await xeroCents()).toBe(8_000);
      });

      it("MUTATION: an answered new note still on its way when the number is given: the $30 alone is asked about, and both notes are made once", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.answer(`${P}-n50`, NEW_NOTE);
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 3_000 })]);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000, 2_000]);
        await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000, 2_000, 3_000]);
        expect(await xeroCents()).toBe(8_000);
      });
    });

    describe("a second failed refund's reversal numbered after the first: the voided note is never asked for more than its own refund", () => {
      const A = `${P}-n50`;

      /**
       * A $50 (noted), B $30 and C $15 (each failed after its note, closed by bank, Xero refusing each reversal), and D $15, which
       * their notes cover, so it has none. A's note is voided: $20 of it is uncovered. Returns B's and C's reversal rows.
       */
      async function twoFailedBesideVoidedFifty(): Promise<{ b: string; c: string }> {
        await f.cardPayment();
        for (const [id, cents] of [["n50", 5_000], ["n30", 3_000], ["n15", 1_500]] as const) {
          await f.cardRefund(cents);
          await f.note({ id: `${P}-${id}`, cents });
        }
        const refusedReversalOf = async (nth: number) => {
          const { reversal } = await f.failAndCloseRefund(nth);
          await f.prisma.xeroSyncOperation.update({ where: { id: reversal!.id }, data: { status: "FAILED", lastErrorMessage: "Xero refused the invoice", completedAt: new Date() } });
          return reversal!.id;
        };
        const b = await refusedReversalOf(2);
        const c = await refusedReversalOf(3);
        await f.cardRefund(1_500);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents).sort((x, y) => x - y)).toEqual([1_500, 3_000]);
        await f.inboundVoid(A);
        return { b, c };
      }
      const numberOfB = () => thirtyMade();
      const numberOfC = (): Said => ({ reversalInvoiceNumber: f.invoiceMadeInXero({ id: `${P}-rev15`, cents: 1_500 }) });
      const asking = async () => (await f.asked()).map(({ creditNoteNumber, heldCents }) => ({ creditNoteNumber, heldCents }));
      const saying = (answer: FixtureAnswer["answer"], cents: number): FixtureAnswer =>
        answer === "recorded-in-xero" ? { answer, creditNoteNumber: f.noteMadeInXero(`${P}-hand-${cents}`, cents) } : answer === "fresh-note" ? NEW_NOTE : NONE_NEEDED;
      const metadataOfA = async () => (await f.linkOf(A)).metadata as Record<string, unknown>;
      const raiseTheRest = async () => {
        await f.enqueue(11_000);
        await f.runQueuedNotes();
      };

      it("MUTATION: $20 noted and $30 asked is the whole $50: C's number leaves A at $30, and D's $15 is raised as any missing note is", async () => {
        const { b, c } = await twoFailedBesideVoidedFifty();
        expect(await asking()).toEqual([{ creditNoteNumber: `CN-${A}`, heldCents: 2_000 }]);
        await f.answer(A, NEW_NOTE);
        await f.runQueuedNotes();

        expect(await resolve(b, numberOfB())).toMatchObject({ status: 200, text: expect.stringContaining("needs an answer") });
        expect(await asking()).toEqual([{ creditNoteNumber: `CN-${A}`, heldCents: 3_000 }]);
        const { text } = await resolve(c, numberOfC());
        expect(text).not.toContain("needs an answer");
        expect(await asking()).toEqual([{ creditNoteNumber: `CN-${A}`, heldCents: 3_000 }]);
        expect(await f.gap()).toMatchObject({ uncoveredCents: 4_500, awaitingOfficerCents: 3_000, cardNoteRaisableCents: 1_500 });

        await raiseTheRest();
        await f.answer(A, NEW_NOTE);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents).slice(2)).toEqual([2_000, 1_500, 3_000]);
        expect(await xeroCents()).toBe(11_000);
      });

      it.each([
        { first: "fresh-note", again: 3_000, second: "fresh-note", settled: 2_000, endsWith: 11_000 },
        { first: "recorded-in-xero", again: 3_000, second: "fresh-note", settled: 2_000, endsWith: 11_000 },
        { first: "fresh-note", again: 3_000, second: "recorded-in-xero", settled: 2_000, endsWith: 11_000 },
        { first: "fresh-note", again: 3_000, second: "none-needed", settled: 2_000, endsWith: 8_000 },
        { first: "recorded-in-xero", again: 3_000, second: "none-needed", settled: 2_000, endsWith: 8_000 },
        // "None is needed" is not a note: its $20 is asked about again with the rest.
        { first: "none-needed", again: 5_000, second: "fresh-note", settled: 0, endsWith: 11_000 },
      ] as const)("MUTATION: $first said first, then $second of $again cents: a third return finds no room on the note", async ({ first, again, second, settled, endsWith }) => {
        const { b, c } = await twoFailedBesideVoidedFifty();
        // "None is needed" is refused while B's or C's reversal could still be made, so it is as an older release recorded it.
        if (first === "none-needed") await answeredNoneNeededAt(2_000);
        else await f.answer(A, saying(first, 2_000));
        await f.runQueuedNotes();
        expect(await resolve(b, numberOfB())).toMatchObject({ status: 200 });
        expect(await asking()).toEqual([{ creditNoteNumber: `CN-${A}`, heldCents: again }]);
        expect(await metadataOfA()).toMatchObject({ amountCents: 5_000, status: "VOIDED", cardRefundVoidAskedAgain: expect.objectContaining({ outcome: first }), ...(settled ? { cardRefundVoidSettledCents: settled } : {}) });

        if (second === "none-needed") await answeredNoneNeededAt(again);
        else await f.answer(A, saying(second, again));
        await f.runQueuedNotes();
        const answered = await metadataOfA();
        const { text } = await resolve(c, numberOfC());
        expect(text).not.toContain("needs an answer");
        expect(await asking()).toEqual([]);
        expect(await metadataOfA()).toEqual(answered);
        await raiseTheRest();
        expect(f.made().at(-1)).toMatchObject({ cents: 1_500 });
        expect(await xeroCents()).toBe(endsWith);
      });

      it("MUTATION: a note answered twice and asked a third time adds both notes up, and keeps what the link says of the void", async () => {
        const { b, c } = await twoFailedBesideVoidedFifty();
        // The $50's note was for $65 in Xero, so a third return still finds $15 of room.
        await f.prisma.$executeRaw`UPDATE "XeroObjectLink" SET "metadata" = "metadata" || '{"amountCents": 6500}'::jsonb WHERE "xeroObjectId" = ${A}`;
        await f.answer(A, NEW_NOTE);
        await f.runQueuedNotes();
        await resolve(b, numberOfB());
        await f.answer(A, NEW_NOTE);
        await f.runQueuedNotes();
        expect(await resolve(c, numberOfC())).toMatchObject({ status: 200, text: expect.stringContaining("needs an answer") });
        expect(await metadataOfA()).toMatchObject({ amountCents: 6_500, status: "VOIDED", cardRefundVoidSettledCents: 5_000, cardRefundVoidShareCents: 1_500 });
        expect(await asking()).toEqual([{ creditNoteNumber: `CN-${A}`, heldCents: 1_500 }]);
      });

      it("MUTATION: an answer that recorded no amount adds nothing, and never costs the link its metadata", async () => {
        const { b } = await twoFailedBesideVoidedFifty();
        const link = await f.linkOf(A);
        const marker = { outcome: "none-needed", at: "2026-06-30T00:00:00.000Z", memberId: f.memberId, note: NONE_REASON };
        for (const [outcome, key] of [["fresh-note", 0], ["none-needed", undefined]] as const) {
          await f.prisma.xeroObjectLink.update({ where: { id: link.id }, data: { metadata: { ...(link.metadata as object), bankRefundVoid: { ...marker, outcome } } } });
          const { settleOutlivedNoneNeeded } = await import("@/lib/card-refund-void-settle");
          const outlived = { note: { link: await f.linkOf(A) }, shareCents: 1_000, askAgain: true } as never;
          await f.prisma.$transaction((tx) => settleOutlivedNoneNeeded(tx, [outlived]));
          const metadata = await metadataOfA();
          expect(metadata).toMatchObject({ amountCents: 5_000, status: "VOIDED", cardRefundVoidShareCents: 1_000 });
          expect(metadata.cardRefundVoidSettledCents).toBe(key);
        }
        expect(b).toEqual(expect.any(String));
      });
    });

    describe("money the number returns under a voided note that was done with", () => {
      /** The $30 of the example, failed and closed beside a $50 and a $20 refund: nobody made its reversal, the $50's note is voided, then the $20's. */
      async function failedThirtyBesideTwoVoided(): Promise<string> {
        await f.cardPayment();
        for (const cents of [5_000, 2_000, 3_000]) {
          await f.cardRefund(cents);
          await f.note({ id: `${P}-n${cents / 100}`, cents });
        }
        const { reversal } = await f.failAndCloseRefund(3);
        await f.prisma.xeroSyncOperation.update({ where: { id: reversal!.id }, data: { status: "FAILED", lastErrorMessage: "Xero refused the invoice", completedAt: new Date() } });
        await f.runQueuedNotes();
        expect(await resolve(reversal!.id, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
        await anHourLater(reversal!.id);
        for (const [cents, at] of [[5_000, "2026-06-29T00:00:00.000Z"], [2_000, "2026-06-30T00:00:00.000Z"]] as const) {
          await f.inboundVoid(`${P}-n${cents / 100}`);
          await f.prisma.$executeRaw`UPDATE "XeroObjectLink" SET "updatedAt" = ${new Date(at)} WHERE "xeroObjectId" = ${`${P}-n${cents / 100}`}`;
        }
        return reversal!.id;
      }
      const markerOf = async (note: string) => ((await f.linkOf(note)).metadata as { bankRefundVoid?: { outcome: string } }).bankRefundVoid?.outcome ?? null;
      const askedAbout = async () => Object.fromEntries((await f.asked()).map(({ creditNoteNumber, heldCents, answeredBefore }) => [creditNoteNumber, { heldCents, before: answeredBefore?.answer ?? null }]));

      it.each([
        { title: "the $50's note waits on an answer", answered: false, asked: { n50: { heldCents: 5_000, before: null }, n20: { heldCents: 2_000, before: "none-needed" } }, made: [3_000] },
        { title: "the $50 has had its new $40 note", answered: true, asked: { n50: { heldCents: 1_000, before: "fresh-note" }, n20: { heldCents: 2_000, before: "none-needed" } }, made: [3_000, 4_000] },
      ] as const)('MUTATION: "None is needed" said of the smaller note and marked spare, $title: it is asked about again, never raised by itself', async ({ answered, asked, made }) => {
        const rowId = await failedThirtyBesideTwoVoided();
        await f.answer(`${P}-n20`, NONE_NEEDED);
        expect(await markerOf(`${P}-n20`)).toBe("spare");
        if (answered) await f.answer(`${P}-n50`, NEW_NOTE);
        await f.runQueuedNotes();

        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200, text: expect.stringContaining("needs an answer") });
        expect(await askedAbout()).toEqual({ [`CN-${P}-n50`]: asked.n50, [`CN-${P}-n20`]: asked.n20 });
        await f.enqueue(10_000);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual(made);
      });

      it.each([
        { title: "nobody had answered", answered: false },
        { title: 'answered "None is needed" first', answered: true },
      ])("MUTATION: the voided note was replaced and the nightly run marked it spare, $title: the money returned is a later refund's, raised as any missing note is, and nobody is asked", async ({ answered }) => {
        await f.cardPayment();
        await f.cardRefund(5_000);
        await f.note({ id: `${P}-n50`, cents: 5_000 });
        await f.inboundVoid(`${P}-n50`);
        await f.prisma.xeroObjectLink.updateMany({ where: { xeroObjectId: `${P}-n50` }, data: { active: false } });
        if (answered) await f.answer(`${P}-n50`, NONE_NEEDED);
        await f.note({ id: `${P}-n50b`, cents: 5_000 });
        await f.cardRefund(3_000);
        await f.note({ id: `${P}-n30`, cents: 3_000 });
        const { markSpareCardRefundVoidsOnPayment } = await import("@/lib/card-refund-void-scan");
        expect(await markSpareCardRefundVoidsOnPayment(f.paymentId, new Date())).toBe(1);
        expect(await markerOf(`${P}-n50`)).toBe("spare");
        const { reversal } = await f.failAndCloseRefund(2);
        await f.prisma.xeroSyncOperation.update({ where: { id: reversal!.id }, data: { status: "FAILED", lastErrorMessage: "Xero refused the invoice", completedAt: new Date() } });
        // The failed $30's note covers the next $30 refund, so none is made for that.
        await f.cardRefund(3_000);
        await f.enqueue(11_000);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000]);

        const { text } = await resolve(reversal!.id, thirtyMade());
        expect(text).not.toContain("needs an answer");
        expect(await askedAbout()).toEqual({});
        await f.enqueue(11_000);
        await f.runQueuedNotes();
        expect(f.made().map(({ cents }) => cents)).toEqual([3_000, 3_000]);
        expect(await xeroCents()).toBe(11_000);
      });
    });

    it("a refund with no voided note of its own is raised as any missing note is: the officer is asked nothing", async () => {
      const rowId = await failedThirtyBesideVoidedFifty();
      await f.prisma.xeroObjectLink.deleteMany({ where: { localId: f.paymentId, xeroObjectId: `${P}-n50` } });
      const { text } = await resolve(rowId, thirtyMade());
      expect(text).not.toContain("needs an answer");
      expect(await f.asked()).toEqual([]);
      expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 0, cardNoteRaisableCents: 5_000 });
      await raiseWhatNobodyHolds();
      expect(await xeroCents()).toBe(8_000);
    });

    it('MUTATION: "none was made" followed by the number of one found since: the officer is asked about the rest, and it cannot be taken back after', async () => {
      const rowId = await failedThirtyBesideVoidedFifty();
      await resolve(rowId, { noReversalInvoiceMade: true });
      await anHourLater(rowId);
      await f.answer(`${P}-n50`, NONE_NEEDED);
      expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 409 });

      expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000, answeredBefore: { answer: "none-needed", reason: NONE_REASON } })]);
      expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 409 });
      expect(await resolve(rowId, thirtyMade({ id: `${P}-other` }))).toMatchObject({ status: 409 });
      expect(await reversalLinks()).toHaveLength(1);
      expect((await rowOf(rowId)).responsePayload).not.toHaveProperty("noReversalInvoiceMade");
      expect(await xeroCents()).toBe(3_000);
    });

    it("the recorded invoice voided in Xero later counts no more, as the worker's own does: the $30's note covers again", async () => {
      const rowId = await failedThirtyBesideVoidedFifty();
      await resolve(rowId, thirtyMade());
      f.invoiceMadeInXero({ id: `${P}-rev`, cents: 3_000, status: "VOIDED" });
      const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
      const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
      await f.withFakeXero(() => reconcileXeroInvoice(`${P}-rev`, CLUB_FORMAT_TEST, { yearEndMonth: 3 }));
      expect(await reversalLinks()).toEqual([expect.objectContaining({ active: false })]);
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);
      expect(await xeroCents()).toBe(6_000);
    });

    it("MUTATION: money free to be raised already is not asked about: only what the number returned is", async () => {
      const rowId = await failedThirtyBesideVoidedFifty();
      await holdTheFiftyTo(1_000);
      expect(await f.gap()).toMatchObject({ awaitingOfficerCents: 1_000, cardNoteRaisableCents: 1_000 });
      expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
      expect(await f.gap()).toMatchObject({ uncoveredCents: 5_000, awaitingOfficerCents: 4_000, cardNoteRaisableCents: 1_000 });
    });

    it.each([
      { inXero: "AUTHORISED", live: true, asked: 5_000 },
      // Voided before it was linked: Xero sends no later change for it, and a resolved row takes no Retry to read it.
      { inXero: "VOIDED", live: false, asked: 2_000 },
    ] as const)("MUTATION: an invoice the app's own run made and linked is on record already: no answer is taken for it, and the row resolves as any other, once Xero says whether it still counts: $inXero", async ({ inXero, live, asked }) => {
      const rowId = await failedThirtyBesideVoidedFifty();
      await linkedByTheWorker(rowId);
      expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 409, text: expect.stringContaining("already on record") });
      f.invoiceMadeInXero({ id: (await reversalLinks())[0]!.xeroObjectId, cents: 3_000, status: inXero });
      expect(await resolve(rowId, {})).toMatchObject({ status: 200 });
      expect(await reversalLinks()).toEqual([expect.objectContaining({ active: live })]);
      expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: asked })]);
    });

    it("MUTATION: the Xero operations list asks about a reversal for its whole amount, says when none was made, and asks nothing once it is linked", async () => {
      const { readResolveReversalPrompts } = await import("@/lib/xero-resolve-reversal-invoice");
      const prompt = async (rowId: string) => (await readResolveReversalPrompts([await rowOf(rowId)]))(rowId);
      const rowId = await failedThirtyBesideVoidedFifty();
      expect(await prompt(rowId)).toEqual({ resolveReversalInvoiceAmountCents: 3_000, replaceReversalInvoiceAmountCents: null, reversalSaidNoneMade: false, reversalReplacedByInvoiceNumber: null });
      await resolve(rowId, { noReversalInvoiceMade: true });
      expect(await prompt(rowId)).toEqual({ resolveReversalInvoiceAmountCents: 3_000, replaceReversalInvoiceAmountCents: null, reversalSaidNoneMade: true, reversalReplacedByInvoiceNumber: null });
      await linkedByTheWorker(rowId);
      expect(await prompt(rowId)).toEqual({ resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: null, reversalSaidNoneMade: false, reversalReplacedByInvoiceNumber: null });
    });

    it("MUTATION: a statement left on a row nobody has resolved says nothing: the reversal is still pending", async () => {
      const rowId = await failedThirtyBesideVoidedFifty();
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { responsePayload: { noReversalInvoiceMade: { at: "2026-06-30T00:00:00.000Z" } } } });
      const { readPendingCardRefundReversalCents } = await import("@/lib/xero-card-refund-reversal-outbox");
      expect(await readPendingCardRefundReversalCents(f.prisma, f.paymentId)).toBe(3_000);
    });

    it("MUTATION: a partly done row is never given the invoice as its own object, which is for its run to record: the link records it", async () => {
      const rowId = await failedThirtyBesideVoidedFifty();
      await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "PARTIAL" } });
      expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
      expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedReason: REASON, xeroObjectId: null });
      expect(await reversalLinks()).toHaveLength(1);
    });

    /** Hold the voided $50 note to these cents, as another note's answer would (`freezeOtherVoidShares`). */
    async function holdTheFiftyTo(cents: number): Promise<string> {
      const { id } = await f.linkOf(`${P}-n50`);
      await f.prisma.$executeRaw`UPDATE "XeroObjectLink" SET "metadata" = "metadata" || jsonb_build_object('cardRefundVoidShareCents', ${cents}::int) WHERE "id" = ${id}`;
      return id;
    }

    /** The claim alone, on the row as it stands: what landed after the route's own reads. */
    async function claimNoneMade(rowId: string) {
      const { claimResolveSayingReversal, readReversalToResolve } = await import("@/lib/xero-resolve-reversal-invoice");
      const operation = await rowOf(rowId);
      return claimResolveSayingReversal({ operation, reversal: readReversalToResolve(operation)!, invoice: null, named: null, readAt: new Date(), reason: REASON, resolvedById: OFFICER_ID });
    }

    /** The reversal as the worker links it. */
    async function linkedByTheWorker(rowId: string) {
      const { closeTaskId } = (await rowOf(rowId)).requestPayload as { closeTaskId: string };
      await f.prisma.xeroObjectLink.create({
        data: { localModel: "Payment", localId: f.paymentId, xeroObjectType: "INVOICE", xeroObjectId: `${P}-worker`, role: "CARD_REFUND_REVERSAL_INVOICE", active: true, metadata: { closeTaskId, amountCents: 3_000 } },
      });
    }

    describe("what is refused, with nothing recorded", () => {
      const nothingRecorded = async (rowId: string) => {
        expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", manuallyResolvedAt: null, xeroObjectId: null });
        expect(await reversalLinks()).toEqual([]);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);
      };

      it.each([
        ["neither answer", () => ({}), 400, "or say that none was made"],
        ["both answers", () => ({ ...thirtyMade(), noReversalInvoiceMade: true as const }), 400, "not both"],
        ["a number Xero does not have", () => ({ reversalInvoiceNumber: "INV-none" }), 409, "Xero has no invoice numbered"],
        ["an invoice for the $20 shown, not the $30 reversed", () => thirtyMade({ cents: 2_000 }), 409, "is for $20.00 in Xero, not $30.00"],
        ["a number two invoices carry", () => (thirtyMade({ id: `${P}-twin`, number: `INV-${P}-rev` }), thirtyMade()), 409, "more than one invoice numbered"],
        ["a refund note's number", () => ({ ...thirtyMade(), creditNoteNumber: "CN-1" }), 409, "doesn't take a credit note number"],
        ["one not approved", () => thirtyMade({ status: "DRAFT" }), 409, "is draft in Xero"],
        ["a voided one", () => thirtyMade({ status: "VOIDED" }), 409, "is voided in Xero"],
        ["a bill, not a sales invoice", () => thirtyMade({ type: "ACCPAY" }), 409, "is not a sales invoice"],
        ["someone else's invoice", () => thirtyMade({ contactId: "contact-other" }), 409, "is for a different contact"],
        ["the booking's own invoice", () => thirtyMade({ id: `inv-${P}` }), 409, "is the booking's own invoice"],
      ] as Array<[string, () => Said, number, string]>)("MUTATION: %s", async (_case, said, status, saying) => {
        const rowId = await failedThirtyBesideVoidedFifty();
        expect(await resolve(rowId, said())).toMatchObject({ status, text: expect.stringContaining(saying) });
        await nothingRecorded(rowId);
        expect(await audits(rowId)).toEqual([expect.objectContaining({ outcome: "failure" })]);
      });

      it("MUTATION: an invoice recorded here for something else", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.prisma.xeroObjectLink.create({ data: { localModel: "Member", localId: `${P}-subscription`, xeroObjectType: "SUBSCRIPTION", xeroObjectId: `${P}-rev`, role: "PRIMARY", active: true } });
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 409, text: expect.stringContaining("already recorded here for something else") });
        await nothingRecorded(rowId);
      });

      it("MUTATION: a live copy of the same job is queued: it could make the invoice again", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const { correlationKey, requestPayload, queueType } = await rowOf(rowId);
        await f.prisma.xeroSyncOperation.create({
          data: { direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "Payment", localId: f.paymentId, status: "PENDING", correlationKey, queueType, requestPayload: requestPayload as object },
        });
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 409, text: expect.stringContaining("A new copy of this Xero document is queued") });
        await nothingRecorded(rowId);
      });

      it("MUTATION: neither the booking's invoice nor its owner has a Xero contact, or the payment is gone: there is nothing to check an invoice against", async () => {
        const { verifyHandMadeReversalInvoice } = await import("@/lib/xero-resolve-reversal-invoice");
        const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
        await failedThirtyBesideVoidedFifty();
        const { reversalInvoiceNumber: invoiceNumber } = thirtyMade() as { reversalInvoiceNumber: string };
        const verify = (paymentId: string) => f.withFakeXero(() => verifyHandMadeReversalInvoice({ paymentId, invoiceNumber, expectedAmountCents: 3_000, format: CLUB_FORMAT_TEST }));
        await expect(verify(`${P}-no-such-payment`)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("no longer exists") });
        const { xeroInvoiceId } = await f.prisma.payment.findUniqueOrThrow({ where: { id: f.paymentId } });
        const { xeroContactId } = await f.prisma.member.findUniqueOrThrow({ where: { id: f.memberId } });
        await f.prisma.payment.update({ where: { id: f.paymentId }, data: { xeroInvoiceId: null } });
        await f.prisma.member.update({ where: { id: f.memberId }, data: { xeroContactId: null } });
        try {
          await expect(verify(f.paymentId)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("cannot be checked") });
        } finally {
          await f.prisma.payment.update({ where: { id: f.paymentId }, data: { xeroInvoiceId } });
          await f.prisma.member.update({ where: { id: f.memberId }, data: { xeroContactId } });
        }
      });

      it("MUTATION: the voided note's link held by another writer: refused at once, and the whole answer is undone", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        // Held to its $20, so the number must write to it.
        const id = await holdTheFiftyTo(2_000);
        await f.prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT 1 FROM "XeroObjectLink" WHERE "id" = ${id} FOR UPDATE`;
          expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 409, text: expect.stringContaining(BUSY) });
        }, { timeout: 20_000 });
        await nothingRecorded(rowId);
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      });
    });

    describe("the app's own stalled run comes back with an invoice after the officer resolved the row", () => {
      const LATE_ID = `${P}-late`;
      /** Eight digits: the redactor blanks any whole text that holds it, so no text may. */
      const LATE_NUMBER = "INV-20260001";
      const NAMED = `Xero id ${LATE_ID}`;
      const alerts = vi.fn(async (_alert: { errorMessage: string }) => ({ deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0 }));
      const receipts = vi.fn(async (_receipt: { invoiceId: string }) => `${P}-receipt`);

      beforeEach(async () => {
        alerts.mockClear();
        receipts.mockReset().mockResolvedValue(`${P}-receipt`);
        const email = await import("@/lib/email");
        vi.spyOn(email, "sendAdminXeroSyncErrorAlert").mockImplementation(alerts as never);
        await f.prisma.alertCooldown.deleteMany({ where: { key: { endsWith: `:${LATE_ID}` } } });
      });
      afterEach(() => vi.restoreAllMocks());

      /**
       * The reversal's REAL worker, called by itself or by the REAL outbox, waiting on Xero past the stale threshold, its row then
       * marked failed. `answers` lets Xero reply.
       */
      async function stalledRun(rowId: string, reply: () => { invoiceID: string; invoiceNumber: string } = () => ({ invoiceID: LATE_ID, invoiceNumber: LATE_NUMBER }), through: "worker" | "outbox" = "worker") {
        const startedAt = new Date("2026-06-30T00:00:00.000Z");
        await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { ...(through === "worker" ? { status: "RUNNING", startedAt } : { status: "PENDING", startedAt: null }), completedAt: null, lastErrorMessage: null } });
        let reached!: () => void;
        const reachedXero = new Promise<void>((done) => (reached = done));
        let answers!: () => void;
        const answered = new Promise<void>((done) => (answers = done));
        const reversalWorker = await import("@/lib/xero-card-refund-reversal-invoice");
        const { createXeroCardRefundReversalInvoice } = reversalWorker;
        const accountingApi = {
          createInvoices: async () => {
            reached();
            await answered;
            return { body: { invoices: [reply()] } };
          },
        };
        const work = (syncOperation: { id: string; startedAt: Date | null }) => createXeroCardRefundReversalInvoice({ syncOperation }, {
          getAuthenticatedXeroClient: async () => ({ xero: { accountingApi }, tenantId: `tenant-${P}` }),
          callXeroApi: (call: () => unknown) => call(),
          findOrCreateXeroContactForInvoicedParty: async () => `contact-${P}`,
          createXeroPaymentForInvoice: receipts,
          getResolvedAccountMapping: async () => ({ itemCode: null, code: "210", codeExplicitlyConfigured: true }),
          getXeroLockDates: async () => ({ periodLockDate: null, endOfYearLockDate: null }),
          retryXeroWriteWithContactRepair: (options: { run: (input: { contactId: string }) => unknown }) => options.run({ contactId: `contact-${P}` }),
        } as never).then((invoiceId) => ({ invoiceId, error: null }), (error: Error) => ({ invoiceId: null, error }));
        const throughOutbox = async () => {
          let worked!: Awaited<ReturnType<typeof work>>;
          vi.spyOn(reversalWorker, "createXeroCardRefundReversalInvoice").mockImplementation(async ({ syncOperation }) => {
            worked = await work(syncOperation as { id: string; startedAt: Date | null });
            if (worked.error) throw worked.error;
            return worked.invoiceId;
          });
          expect(await f.runQueuedNotes()).toMatchObject({ failed: 0, skipped: 1 });
          return worked;
        };
        const ended = through === "worker" ? work({ id: rowId, startedAt }) : throughOutbox();
        await Promise.race([reachedXero, ended.then(({ error }) => Promise.reject(error ?? new Error("The run ended before it reached Xero")))]);
        return {
          markFailed: async () => {
            const { markStaleRunningXeroOperationFailed } = await import("@/lib/xero-stale-operations");
            const twelveHoursOn = new Date((await rowOf(rowId)).startedAt!.getTime() + 12 * 60 * 60 * 1000);
            expect(await markStaleRunningXeroOperationFailed(rowId, async () => undefined, twelveHoursOn)).toMatchObject({ outcome: "marked", returnedTo: "FAILED" });
          },
          comesBack: async () => {
            answers();
            return ended;
          },
        };
      }

      const lateAudits = () => f.prisma.auditLog.findMany({ where: { action: "xero.refund_reversal_invoice.late_invoice_not_recorded", targetId: f.bookingId }, select: { category: true, metadata: true } });
      const linkedInvoices = async () => (await reversalLinks()).map(({ xeroObjectId, active }) => ({ xeroObjectId, active }));

      it("MUTATION: after the officer gave another invoice's number, the late one is not linked or paid, and the officers are told Xero may hold two", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
        const resolved = await rowOf(rowId);

        expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: `${P}-rev`, active: true }]);
        expect(await rowOf(rowId)).toEqual(resolved);
        expect(receipts).not.toHaveBeenCalled();
        expect(await lateAudits()).toEqual([{ category: "xero", metadata: expect.objectContaining({ reason: "another-invoice", invoiceId: LATE_ID }) }]);
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringMatching(/invoice for \$30\.00 \(Xero id race-1102-late, .*Xero may now hold two.*press Retry to finish it/)]);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      });

      it("MUTATION: after the officer gave this very invoice's number, nothing changes and nobody is alarmed", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        expect(await resolve(rowId, thirtyMade({ id: LATE_ID }))).toMatchObject({ status: 200 });
        const resolved = await rowOf(rowId);
        const [link] = await reversalLinks();

        expect((await run.comesBack()).error?.message).toContain("already has on record");
        expect(await rowOf(rowId)).toEqual(resolved);
        expect(await reversalLinks()).toEqual([link]);
        expect(receipts).not.toHaveBeenCalled();
        expect(alerts).not.toHaveBeenCalled();
        expect(await lateAudits()).toEqual([]);
      });

      it('MUTATION: after "none was made", the officer is asked again with its number: nothing is raised by itself, and its number then asks about the whole $50', async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
        await anHourLater(rowId);
        // The $20 left over is answered on the strength of it.
        expect(await f.answer(`${P}-n50`, NONE_NEEDED)).toMatchObject({ amountCents: 2_000 });

        expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
        const { readUnstatedReversalRowIds } = await import("@/lib/xero-card-refund-reversal-outbox");
        expect(await readUnstatedReversalRowIds(f.prisma, f.paymentId)).toEqual([rowId]);
        expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", manuallyResolvedReason: REASON, lastErrorMessage: expect.stringContaining(NAMED) });
        expect(await linkedInvoices()).toEqual([]);
        expect(receipts).not.toHaveBeenCalled();
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringContaining("record this invoice's number")]);
        await raiseWhatNobodyHolds();
        expect(f.made()).toHaveLength(1);

        expect(await resolve(rowId, thirtyMade({ id: LATE_ID }))).toMatchObject({ status: 200 });
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: true }]);
        await raiseWhatNobodyHolds();
        expect(f.made()).toHaveLength(1);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
      });

      it("MUTATION: on a row resolved without saying, the late invoice is not linked by itself: the officer is still asked", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        await resolvedWithoutSaying(rowId);

        await run.comesBack();
        expect(await linkedInvoices()).toEqual([]);
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedReason: "Invoiced by hand", lastErrorMessage: expect.stringContaining(NAMED) });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);
      });

      it.each(["worker", "outbox"] as const)('MUTATION: a late refusal from Xero, run by the %s, never takes "none was made" off the row', async (through) => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId, () => { throw new Error("Xero timed out"); }, through);
        await run.markFailed();
        expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
        const resolved = await rowOf(rowId);

        expect((await run.comesBack()).error?.message).toBe("Xero timed out");
        expect(await rowOf(rowId)).toEqual(resolved);
        const { readUnstatedReversalRowIds } = await import("@/lib/xero-card-refund-reversal-outbox");
        expect(await readUnstatedReversalRowIds(f.prisma, f.paymentId)).toEqual([]);
      });

      it.each([
        { where: "on another payment", localId: () => `${P}-other-payment`, saidNone: false },
        { where: "on this payment", localId: () => f.paymentId, saidNone: false },
        { where: "on another payment, after \"none was made\" here", localId: () => `${P}-other-payment`, saidNone: true },
      ])("MUTATION: an officer gave the late invoice as another failed refund's, $where: it reverses that one only, and this row asks for its own", async ({ localId, saidNone }) => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        if (saidNone) expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
        const theirs = await f.prisma.xeroObjectLink.create({
          data: { localModel: "Payment", localId: localId(), xeroObjectType: "INVOICE", xeroObjectId: LATE_ID, role: "CARD_REFUND_REVERSAL_INVOICE", active: true, metadata: { closeTaskId: `${P}-other-close`, amountCents: 3_000 } },
        });
        try {
          expect((await run.comesBack()).error).not.toBeNull();
          expect(await f.prisma.xeroObjectLink.findMany({ where: { xeroObjectId: LATE_ID } })).toEqual([theirs]);
          expect(receipts).not.toHaveBeenCalled();
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", xeroObjectId: null, lastErrorMessage: expect.stringContaining("already on record for another failed refund") });
          const { readUnstatedReversalRowIds } = await import("@/lib/xero-card-refund-reversal-outbox");
          expect(await readUnstatedReversalRowIds(f.prisma, f.paymentId)).toEqual(saidNone ? [rowId] : []);
          expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringContaining("Do not void it")]);
          expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
          expect(await linkedInvoices()).toContainEqual({ xeroObjectId: `${P}-rev`, active: true });
        } finally {
          await f.prisma.xeroObjectLink.deleteMany({ where: { id: theirs.id } });
        }
      });

      it("marked failed and nobody resolved it: the late invoice is linked and its row succeeds, as before", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();

        expect(await run.comesBack()).toEqual({ invoiceId: LATE_ID, error: null });
        expect(await rowOf(rowId)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: LATE_ID, requestPayload: expect.objectContaining({ closeTaskId: expect.any(String), invoices: [expect.anything()] }) });
        expect(await reversalLinks()).toEqual([expect.objectContaining({ xeroObjectId: LATE_ID, active: true, metadata: expect.objectContaining({ amountCents: 3_000, documentDate: "2026-07-01" }) })]);
        expect(receipts).toHaveBeenCalledTimes(1);
        expect(alerts).not.toHaveBeenCalled();
      });

      it("MUTATION: the invoice is on record before its receipt, so a row resolved while the receipt is slow is not asked about", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        receipts.mockImplementation(async () => {
          expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: true }]);
          throw new Error("Xero refused the receipt");
        });

        expect(await run.comesBack()).toEqual({ invoiceId: LATE_ID, error: null });
        expect(await rowOf(rowId)).toMatchObject({ status: "PARTIAL", responsePayload: expect.objectContaining({ paymentError: expect.anything() }) });
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: true }]);
      });

      it("MUTATION: the record cannot get the payment's row: the job fails naming the invoice, the officers are told, and its number is then taken", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await recordFindsNoSession();

        expect((await run.comesBack()).error?.message).toContain(`Xero made reversal invoice (${NAMED}`);
        expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", lastErrorMessage: expect.stringContaining(NAMED) });
        expect(await linkedInvoices()).toEqual([]);
        expect(receipts).not.toHaveBeenCalled();
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringContaining("Resolve the operation by hand")]);

        expect(await resolve(rowId, thirtyMade({ id: LATE_ID }))).toMatchObject({ status: 200 });
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: true }]);
      });

      /** The record's first lock is refused, as on a pool with no session free. */
      async function recordFindsNoSession() {
        const transactions = await import("@/lib/payment-transactions");
        vi.spyOn(transactions, "lockPaymentForRefundedTotal").mockRejectedValueOnce(Object.assign(new Error("Unable to start a transaction in the given time."), { code: "P2028" }));
      }

      it.each(["worker", "outbox"] as const)('MUTATION: the record fails after "none was made", run by the %s: the answer is still taken back, and the officer is asked with its number', async (through) => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId, undefined, through);
        await run.markFailed();
        expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
        await recordFindsNoSession();

        expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
        const { readUnstatedReversalRowIds } = await import("@/lib/xero-card-refund-reversal-outbox");
        expect(await readUnstatedReversalRowIds(f.prisma, f.paymentId)).toEqual([rowId]);
        expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", manuallyResolvedReason: REASON, lastErrorMessage: expect.stringContaining(NAMED) });
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringContaining("record this invoice's number")]);
        expect(await linkedInvoices()).toEqual([]);
        expect(receipts).not.toHaveBeenCalled();
      });

      it("MUTATION: the record fails after the officer gave another invoice's number: that answer stands, and the officers are told Xero may hold two, never to record this one", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
        const resolved = await rowOf(rowId);
        await recordFindsNoSession();

        expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
        expect(await rowOf(rowId)).toEqual(resolved);
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: `${P}-rev`, active: true }]);
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringMatching(/Xero may now hold two\. Check in Xero, and void this one/)]);
      });

      it.each([
        { title: "none was made", said: { noReversalInvoiceMade: true } as Said, before: false, unstated: true },
        { title: "another invoice's number", said: null, before: false, unstated: false },
        { title: "another invoice's number, on a row resolved before,", said: null, before: true, unstated: false },
      ])("MUTATION: the record fails and the officer says $title while it looks at the row: it looks again, and goes by what they said", async ({ said, before, unstated }) => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        if (before) await resolvedWithoutSaying(rowId);
        await recordFindsNoSession();
        const { prisma } = await import("@/lib/prisma");
        const update = prisma.xeroSyncOperation.updateMany.bind(prisma.xeroSyncOperation);
        const answer = said ?? thirtyMade();
        vi.spyOn(prisma.xeroSyncOperation, "updateMany").mockImplementationOnce((async (args: Parameters<typeof update>[0]) => {
          expect(await resolve(rowId, answer)).toMatchObject({ status: 200 });
          // The clock is frozen, so the answer's own write leaves `updatedAt` where it was.
          if (before) await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { updatedAt: new Date("2026-07-01T00:05:00.000Z") } });
          return update(args);
        }) as never);

        expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
        const { readUnstatedReversalRowIds } = await import("@/lib/xero-card-refund-reversal-outbox");
        expect(await readUnstatedReversalRowIds(f.prisma, f.paymentId)).toEqual(unstated ? [rowId] : []);
        expect((await rowOf(rowId)).lastErrorMessage).toEqual(unstated ? expect.stringContaining(NAMED) : expect.not.stringContaining(LATE_ID));
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringContaining(unstated ? "record this invoice's number" : "void this one")]);
      });

      it("MUTATION: the record fails and so does the first look at the row: it looks again, 'none was made' does not stand, and the officers are told once", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
        await recordFindsNoSession();
        const { prisma } = await import("@/lib/prisma");
        vi.spyOn(prisma.xeroSyncOperation, "findUniqueOrThrow").mockRejectedValueOnce(new Error("Can't reach database server"));
        const timer = vi.spyOn(globalThis, "setTimeout");

        expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
        expect(timer).toHaveBeenCalledWith(expect.any(Function), 1_000);
        const { readUnstatedReversalRowIds } = await import("@/lib/xero-card-refund-reversal-outbox");
        expect(await readUnstatedReversalRowIds(f.prisma, f.paymentId)).toEqual([rowId]);
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.not.stringContaining("Resolve the operation by hand")]);
      });

      it("MUTATION: the record and every look at the row fail: the alert says what to do whatever the operation has on record", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        await recordFindsNoSession();
        const { prisma } = await import("@/lib/prisma");
        const look = vi.spyOn(prisma.xeroSyncOperation, "findUniqueOrThrow");
        for (let looks = 0; looks < 4; looks += 1) look.mockRejectedValueOnce(new Error("Can't reach database server"));

        expect((await run.comesBack()).error?.message).toContain(NAMED);
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringMatching(/another that is live in Xero, void this one; if that one was voided, press "Record its replacement" and give the number of the one you are keeping, .* then void any other that is still live/)]);
        expect(await linkedInvoices()).toEqual([]);
      });

      it("MUTATION: either answer from a dialog opened before the row named the invoice is refused; after a reload its number is taken", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        const opened = (await rowOf(rowId)).updatedAt.toISOString();
        await recordFindsNoSession();
        await run.comesBack();
        // The clock is frozen, so the run's own write leaves `updatedAt` where it was.
        await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { updatedAt: new Date("2026-07-01T00:05:00.000Z") } });

        const late = thirtyMade({ id: LATE_ID });
        for (const seen of [opened, null]) {
          for (const said of [{ noReversalInvoiceMade: true } as const, late]) {
            expect(await resolve(rowId, said, seen)).toEqual({ status: 409, text: expect.stringContaining("changed after you opened it") });
          }
        }
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedAt: null });
        expect(await resolve(rowId, late)).toMatchObject({ status: 200 });
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: true }]);
      });

      it("MUTATION: the record fails on a row nobody has resolved: the row names the invoice before anyone is told of it", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        await recordFindsNoSession();
        const named: Array<string | null> = [];
        alerts.mockImplementationOnce(async () => {
          named.push((await rowOf(rowId)).lastErrorMessage);
          return { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0 };
        });
        await run.comesBack();
        expect(named).toEqual([expect.stringContaining(NAMED)]);
      });

      it("MUTATION: the invoice on record was voided in Xero before the late one came: nobody is told to void the only one left", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
        f.invoiceMadeInXero({ id: `${P}-rev`, cents: 3_000, status: "VOIDED" });
        const { reconcileXeroInvoice } = await import("@/lib/xero-inbound/invoice");
        const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
        await f.withFakeXero(() => reconcileXeroInvoice(`${P}-rev`, CLUB_FORMAT_TEST, { yearEndMonth: 3 }));

        expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: `${P}-rev`, active: false }]);
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringMatching(/was voided in Xero, so this one may be the only one left.*press "Record its replacement"/)]);

        // As the alert says (ALP-1160): the late one is recorded in the voided one's place.
        expect(await resolve(rowId, { reversalInvoiceNumber: f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000 }) })).toMatchObject({ status: 200 });
        expect(await linkedInvoices()).toEqual(expect.arrayContaining([{ xeroObjectId: `${P}-rev`, active: false }, { xeroObjectId: LATE_ID, active: true }]));
      });

      it("MUTATION: the record fails after the officer gave this very invoice's number: it is on record, no receipt is taken and nobody is alarmed", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        expect(await resolve(rowId, thirtyMade({ id: LATE_ID }))).toMatchObject({ status: 200 });
        const resolved = await rowOf(rowId);
        await recordFindsNoSession();

        expect((await run.comesBack()).error?.message).toContain("already has on record");
        expect(await rowOf(rowId)).toEqual(resolved);
        expect(receipts).not.toHaveBeenCalled();
        expect(alerts).not.toHaveBeenCalled();
      });

      it.each([
        { inXero: "AUTHORISED", ends: { invoiceId: LATE_ID, error: null }, live: true },
        { inXero: "VOIDED", ends: { invoiceId: null, error: null }, live: false },
      ] as const)("MUTATION: the record commits but its answer is lost: the invoice is on record, nobody is told to record it, and it is read before its receipt: $inXero", async ({ inXero, ends, live }) => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        const { prisma } = await import("@/lib/prisma");
        const transaction = prisma.$transaction.bind(prisma) as (...args: unknown[]) => Promise<unknown>;
        vi.spyOn(prisma, "$transaction").mockImplementationOnce((async (...args: unknown[]) => {
          await transaction(...args);
          throw Object.assign(new Error("Transaction already closed"), { code: "P2028" });
        }) as never);

        f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000, status: inXero });
        expect(await f.withFakeXero(() => run.comesBack())).toEqual(ends);
        expect(await rowOf(rowId)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: ends.invoiceId });
        expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: live }]);
        expect(receipts).toHaveBeenCalledTimes(live ? 1 : 0);
        expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual(live ? [] : [expect.stringContaining('press "Record its replacement"')]);
      });

      it("MUTATION: the officer's number and the late invoice at the same moment: the second to reach the payment sees the first", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const run = await stalledRun(rowId);
        await run.markFailed();
        const said = thirtyMade();
        const [answered, late] = await Promise.all([resolve(rowId, said), run.comesBack()]);
        const links = await linkedInvoices();
        expect(links).toHaveLength(1);
        if (answered.status === 200) expect({ links, late: late.error?.name }).toEqual({ links: [{ xeroObjectId: `${P}-rev`, active: true }], late: "ReversalInvoiceNotRecordedError" });
        else expect({ links, late: late.invoiceId }).toEqual({ links: [{ xeroObjectId: LATE_ID, active: true }], late: LATE_ID });
      });

      describe("the row names the invoice it could not record", () => {
        const UNRECORDED = { lastErrorCode: "REVERSAL_INVOICE_UNRECORDED", lastErrorMessage: expect.stringContaining(`Xero made reversal invoice (${NAMED}, https://`), responsePayload: expect.objectContaining({ unrecordedReversalInvoiceId: LATE_ID }), xeroObjectId: null };
        const NOTHING_NAMED = { lastErrorCode: null, lastErrorMessage: null, responsePayload: expect.not.objectContaining({ unrecordedReversalInvoiceId: expect.anything() }) };
        const LIVE = "it is still live there";

        /** The stalled run comes back and its record fails: the row names the late invoice, which Xero shows as `status`. */
        async function namedRow(options?: { saidNone?: boolean; status?: string }): Promise<string> {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          await run.markFailed();
          if (options?.saidNone) expect(await resolve(rowId, { noReversalInvoiceMade: true })).toMatchObject({ status: 200 });
          f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000, status: options?.status });
          await recordFindsNoSession();
          await run.comesBack();
          return rowId;
        }

        /** What the panel says of the row, from the fields the list sends it. */
        async function explained(rowId: string) {
          const { explainXeroFailure } = await import("@/lib/xero-failure-explanation");
          const { lastErrorCode: code, lastErrorMessage: message, entityType } = await rowOf(rowId);
          return explainXeroFailure({ code, message, entityType });
        }

        /** Every way a person or the nightly run can press Retry on the row. */
        async function retry(rowId: string) {
          const { retryXeroSyncOperation } = await import("@/lib/xero-operation-retry");
          const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
          return retryXeroSyncOperation(rowId, CLUB_FORMAT_TEST);
        }

        /** What the Retry all route says it did not queue. The database is shared, so its list is narrowed to this row, and only if the row is on it. */
        async function retryAllSkips(rowId: string) {
          const failures = await import("@/lib/xero-admin-failures");
          const overview = await failures.getFailedXeroOperationOverview({ limit: 1_000 });
          vi.spyOn(failures, "getFailedXeroOperationOverview").mockResolvedValueOnce({ ...overview, activeOperations: overview.activeOperations.filter(({ id }) => id === rowId) });
          vi.spyOn(await import("@/lib/audit"), "logAudit").mockImplementationOnce(() => undefined);
          const { POST } = await import("@/app/api/admin/xero/operations/retry-all/route");
          const response = await POST(new Request("http://localhost/api/admin/xero/operations/retry-all", { method: "POST" }));
          return ((await response.json()) as { skippedOperations?: Array<{ id: string; reason: string }> }).skippedOperations;
        }

        it.each([{ saidNone: false }, { saidNone: true }])("MUTATION: marked failed first, and 'none was made' said $saidNone: the panel says Xero made it, links to it and says not to retry", async ({ saidNone }) => {
          const rowId = await namedRow({ saidNone });
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", ...UNRECORDED, manuallyResolvedAt: saidNone ? expect.any(Date) : null });
          expect(await explained(rowId)).toMatchObject({
            kind: "REVERSAL_NOT_RECORDED",
            headline: expect.stringContaining("Xero made the invoice"),
            nextStep: expect.stringContaining("Do not retry"),
            xeroLink: { url: expect.stringContaining(LATE_ID) },
            technicalDetail: expect.stringContaining(NAMED),
          });
          const told = await f.prisma.auditLog.findMany({ where: { targetId: f.bookingId, action: "xero.refund_reversal_invoice.late_invoice_not_recorded" }, select: { details: true } });
          expect([...told.map(({ details }) => details), ...alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)]).toEqual([expect.stringContaining(NAMED), expect.stringContaining(NAMED)]);
        });

        it("MUTATION: an unresolved row is failed at once, so its number can be given without marking it failed", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          await recordFindsNoSession();
          let told: Awaited<ReturnType<typeof rowOf>> | null = null;
          alerts.mockImplementationOnce(async () => {
            told = await rowOf(rowId);
            return { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0 };
          });
          await run.comesBack();
          expect(told).toMatchObject({ status: "FAILED", completedAt: expect.any(Date), startedAt: expect.any(Date), ...UNRECORDED });
          expect(await resolve(rowId, thirtyMade({ id: LATE_ID, number: LATE_NUMBER }))).toMatchObject({ status: 200 });
          expect(await rowOf(rowId)).toMatchObject({ ...NOTHING_NAMED, xeroObjectId: LATE_ID });
        });

        it("MUTATION: Retry, Requeue and Retry all refuse it, and a retry queued before it was named closes as skipped, not failed", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          await run.markFailed();
          const { enqueueXeroSyncOperationRetry, processQueuedXeroOperationRetries } = await import("@/lib/xero-operation-queue");
          const { queueOperationId } = await enqueueXeroSyncOperationRetry(rowId);
          await recordFindsNoSession();
          await run.comesBack();
          const named = await rowOf(rowId);

          await expect(retry(rowId)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("Do not retry") });
          await expect(enqueueXeroSyncOperationRetry(rowId)).rejects.toThrow("Do not retry");
          const { UNRECORDED_REVERSAL_INVOICE_RETRY_REASON } = await import("@/lib/xero-unrecorded-reversal-invoice");
          expect(await retryAllSkips(rowId)).toEqual([{ id: rowId, reason: UNRECORDED_REVERSAL_INVOICE_RETRY_REASON }]);
          const { CLUB_FORMAT_TEST } = await import("./support/club-format-fixture");
          expect(await processQueuedXeroOperationRetries(undefined, CLUB_FORMAT_TEST)).toMatchObject({ found: 1, skipped: 1, failed: 0, succeeded: 0 });
          expect(await rowOf(queueOperationId)).toMatchObject({ status: "CANCELLED", lastErrorMessage: null, responsePayload: expect.objectContaining({ skipped: "unrecorded-reversal-invoice" }) });
          expect(await rowOf(rowId)).toEqual(named);
        });

        it("MUTATION: an invoice named between Retry's check and its write is not cleared by it", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          await run.markFailed();
          const { prisma } = await import("@/lib/prisma");
          const read = prisma.xeroSyncOperation.findUnique.bind(prisma.xeroSyncOperation);
          vi.spyOn(prisma.xeroSyncOperation, "findUnique").mockImplementationOnce((async (args: Parameters<typeof read>[0]) => {
            const row = await read(args);
            await recordFindsNoSession();
            await run.comesBack();
            return row;
          }) as never);
          await expect(retry(rowId)).rejects.toMatchObject({ name: "XeroOperationUnrecordedReversalError", status: 409 });
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", ...UNRECORDED });
        });

        it("MUTATION: a failed row with no code, or another one, is still retried", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", lastErrorCode: null });
          await retry(rowId);
          expect(await rowOf(rowId)).toMatchObject({ status: "PENDING" });
          await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED", lastErrorCode: "ORPHANED_STALE_RUNNING" } });
          await retry(rowId);
          expect(await rowOf(rowId)).toMatchObject({ status: "PENDING", lastErrorCode: null });
        });

        /** A second run claims the row while the first is still out in Xero; then the first comes back and names its invoice. */
        async function namedUnderASecondRun() {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          await run.markFailed();
          await retry(rowId);
          const { claimXeroSyncOperationToRunning } = await import("@/lib/xero-operation-claim");
          const second = await claimXeroSyncOperationToRunning(rowId, {});
          expect(second).toEqual({ id: rowId, startedAt: FROZEN_AT });
          await recordFindsNoSession();
          await run.comesBack();
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", startedAt: null, completedAt: expect.any(Date), ...UNRECORDED });
          return { rowId, second: second! };
        }

        it("MUTATION: a second run holding the row cannot fail, part-finish or give back over the name", async () => {
          const { rowId, second } = await namedUnderASecondRun();
          const named = await rowOf(rowId);
          const { failXeroSyncOperation, completeXeroSyncOperation } = await import("@/lib/xero-sync");
          await failXeroSyncOperation(second, new Error("Xero timed out"));
          await completeXeroSyncOperation(second, { status: "PARTIAL", responsePayload: { paymentError: "Xero refused the receipt" } });
          expect(await rowOf(rowId)).toEqual(named);
        });

        /** Another run's REAL record of the invoice Xero answered it with, for the same close. */
        async function recordedBy(claim: { id: string; startedAt: Date | null }, invoiceId = LATE_ID) {
          const { recordCreatedReversalInvoice } = await import("@/lib/xero-reversal-invoice-record");
          const requestPayload = (await rowOf(claim.id)).requestPayload as Record<string, unknown> & { closeTaskId: string };
          return recordCreatedReversalInvoice({
            claim, reversal: { bookingId: f.bookingId, paymentId: f.paymentId, closeTaskId: requestPayload.closeTaskId, amountCents: 3_000 },
            invoiceId, invoiceNumber: LATE_NUMBER, documentDate: "2026-07-01", requestPayload,
          });
        }

        /** The run whose record landed then fails to take the receipt. */
        async function receiptFails(claim: { id: string; startedAt: Date | null }) {
          const { completeXeroSyncOperation } = await import("@/lib/xero-sync");
          await completeXeroSyncOperation(claim, { status: "PARTIAL", responsePayload: { paymentError: "Xero refused the receipt" }, xeroObjectType: "INVOICE", xeroObjectId: LATE_ID });
        }

        it("MUTATION: the second run records the invoice and its receipt fails: the row is that run's again, partly done, and Retry finishes it", async () => {
          const { rowId, second } = await namedUnderASecondRun();
          alerts.mockClear();
          await recordedBy(second);
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", startedAt: second.startedAt, ...NOTHING_NAMED });
          await receiptFails(second);
          expect(await rowOf(rowId)).toMatchObject({ status: "PARTIAL", xeroObjectId: LATE_ID, lastErrorCode: null });
          expect(alerts).not.toHaveBeenCalled();
          expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: true }]);
          await retry(rowId);
          expect(await rowOf(rowId)).toMatchObject({ status: "PENDING" });
        });

        it("MUTATION: an earlier run records the invoice while this one is telling the officers: this one's own failure never puts the name back", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          const earlier = { id: rowId, startedAt: new Date("2026-06-29T00:00:00.000Z") };
          await recordFindsNoSession();
          alerts.mockImplementationOnce(async () => {
            await recordedBy(earlier);
            return { deliveryAllowed: true, recipients: 1, sent: 1, queuedForRetry: 0, notDelivered: 0 };
          });
          expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceRecordFailedError");
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", ...NOTHING_NAMED });
          await receiptFails(earlier);
          await retry(rowId);
          expect(await rowOf(rowId)).toMatchObject({ status: "PENDING" });
        });

        it("MUTATION: a run that records a different invoice reports the one the row named, unless that one reverses another refund", async () => {
          const { rowId, second } = await namedUnderASecondRun();
          alerts.mockClear();
          await recordedBy(second, `${P}-other`);
          expect(await rowOf(rowId)).toMatchObject(NOTHING_NAMED);
          expect(await linkedInvoices()).toEqual([{ xeroObjectId: `${P}-other`, active: true }]);
          expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringMatching(new RegExp(`${NAMED}|${LATE_ID}`))]);
          expect((await lateAudits()).map(({ metadata }) => metadata)).toContainEqual(expect.objectContaining({ invoiceId: LATE_ID, reason: "replaced" }));
        });

        it("MUTATION: the named invoice was voided in Xero, as the row says to do, before the second run recorded it: it counts as nothing and is not paid", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          const first = await stalledRun(rowId);
          await first.markFailed();
          const second = await stalledRun(rowId);
          await recordFindsNoSession();
          await first.comesBack();
          expect(await rowOf(rowId)).toMatchObject(UNRECORDED);
          f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000, status: "VOIDED" });
          expect(await f.withFakeXero(() => second.comesBack())).toEqual({ invoiceId: null, error: null });
          expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: false }]);
          expect(receipts).not.toHaveBeenCalled();
          expect(await rowOf(rowId)).toMatchObject({ status: "SUCCEEDED", lastErrorCode: null, xeroObjectId: null });
          expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);
          // An officer may have made another in its place, whose number is taken (ALP-1160).
          expect(alerts).toHaveBeenLastCalledWith(expect.objectContaining({ errorMessage: expect.stringMatching(new RegExp(`${NAMED}.*press "Record its replacement"`)) }));
          expect(await resolve(rowId, thirtyMade())).toMatchObject({ status: 200 });
          const kept = await rowOf(rowId);
          expect(kept).toMatchObject({ status: "SUCCEEDED", xeroObjectId: null, manuallyResolvedAt: null });
          const { readResolveReversalPrompts } = await import("@/lib/xero-resolve-reversal-invoice");
          expect((await readResolveReversalPrompts([kept]))(rowId)).toMatchObject({ replaceReversalInvoiceAmountCents: null, reversalReplacedByInvoiceNumber: `INV-${P}-rev` });
          expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
        });

        it("MUTATION: voided while Xero could not be read before the receipt: Retry reads it again, takes no receipt and counts it as nothing", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          receipts.mockRejectedValue(new Error("Invoice is not of valid status for payment"));
          const inbound = await import("@/lib/xero-inbound/invoice");
          const unread = vi.spyOn(inbound, "reconcileXeroInvoice").mockRejectedValue(new Error("Xero is away"));
          await run.comesBack();
          expect(await rowOf(rowId)).toMatchObject({ status: "PARTIAL", xeroObjectId: LATE_ID });
          unread.mockRestore();
          receipts.mockClear();
          f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000, status: "VOIDED" });
          await retry(rowId);
          const again = (await import("@/lib/xero-operation-claim")).claimXeroSyncOperationToRunning(rowId, {});
          const { createXeroCardRefundReversalInvoice } = await import("@/lib/xero-card-refund-reversal-invoice");
          expect(await f.withFakeXero(async () => createXeroCardRefundReversalInvoice({ syncOperation: (await again)! }))).toBeNull();
          expect(receipts).not.toHaveBeenCalled();
          expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: false }]);
          expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);
        });

        it("MUTATION: two runs name two invoices on a row said to have none: the officers are told of the first again, which the row no longer names", async () => {
          const rowId = await namedRow({ saidNone: true });
          alerts.mockClear();
          await recordFindsNoSession();
          await expect(recordedBy({ id: rowId, startedAt: new Date("2026-06-29T00:00:00.000Z") }, `${P}-other`)).rejects.toThrow("Do not retry");
          expect(await rowOf(rowId)).toMatchObject({ responsePayload: expect.objectContaining({ unrecordedReversalInvoiceId: `${P}-other` }) });
          expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([
            expect.stringMatching(new RegExp(`${NAMED}.*void it if it is still live`)),
            expect.stringContaining(`Xero id ${P}-other`),
          ]);
        });

        it("MUTATION: the invoice's own number is taken as any other, and the row then names nothing", async () => {
          const rowId = await namedRow();
          expect(await resolve(rowId, thirtyMade({ id: LATE_ID, number: LATE_NUMBER }))).toMatchObject({ status: 200 });
          expect(await rowOf(rowId)).toMatchObject({ ...NOTHING_NAMED, xeroObjectId: LATE_ID, manuallyResolvedReason: REASON });
          expect(await linkedInvoices()).toEqual([{ xeroObjectId: LATE_ID, active: true }]);
          expect(await xeroCents()).toBe(3_000);
        });

        it.each([
          { answer: '"none was made"', said: () => ({ noReversalInvoiceMade: true }) as Said, links: [] as unknown[] },
          { answer: "a different number", said: () => thirtyMade(), links: [{ xeroObjectId: `${P}-rev`, active: true }] },
        ])("MUTATION: $answer is refused while the named invoice is live, or Xero does not show it, and taken once it is voided", async ({ said, links }) => {
          const rowId = await namedRow();
          const named = await rowOf(rowId);
          expect(await resolve(rowId, said())).toMatchObject({ status: 409, text: expect.stringContaining(LIVE) });
          // Xero answers with no such invoice.
          f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000, status: "" });
          expect(await resolve(rowId, said())).toMatchObject({ status: 409, text: expect.stringContaining("Xero did not return that invoice") });
          expect(await rowOf(rowId)).toEqual(named);
          expect(await linkedInvoices()).toEqual([]);

          f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000, status: "VOIDED" });
          expect(await resolve(rowId, said())).toMatchObject({ status: 200 });
          expect(await rowOf(rowId)).toMatchObject({ ...NOTHING_NAMED, manuallyResolvedReason: REASON });
          expect(await linkedInvoices()).toEqual(links);
        });

        it("MUTATION: an invoice named after the route read the row is not left out by the claim", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          await f.prisma.xeroSyncOperation.update({ where: { id: rowId }, data: { responsePayload: { unrecordedReversalInvoiceId: LATE_ID } } });
          await expect(claimNoneMade(rowId)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(CHANGED) });
          expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedAt: null });
        });

        describe("and an officer gives that invoice as another failed refund's", () => {
          const OTHERS_WORDS = "already belongs to another failed refund";
          /** The other failed refund's link, on this payment or another one. */
          const givenToTheOther = (localId: string) =>
            f.prisma.xeroObjectLink.create({
              data: { localModel: "Payment", localId, xeroObjectType: "INVOICE", xeroObjectId: LATE_ID, role: "CARD_REFUND_REVERSAL_INVOICE", active: true, metadata: { closeTaskId: `${P}-other-close`, amountCents: 3_000 } },
            });
          afterEach(() => f.prisma.xeroObjectLink.deleteMany({ where: { xeroObjectId: LATE_ID } }));

          const cases = (["before the late run came back", "after this row named it"] as const).flatMap((when) =>
            (["this payment", "another payment"] as const).flatMap((where) =>
              (["none was made", "its own invoice's number"] as const).map((answer) => ({ when, where, answer }))));
          it.each(cases)("MUTATION: $when, on $where: its number is refused here, and '$answer' is taken with it live in Xero", async ({ when, where, answer }) => {
            const localId = where === "this payment" ? f.paymentId : `${P}-other-payment`;
            let rowId: string;
            if (when === "after this row named it") {
              rowId = await namedRow();
              await givenToTheOther(localId);
            } else {
              rowId = await failedThirtyBesideVoidedFifty();
              const run = await stalledRun(rowId);
              await run.markFailed();
              await givenToTheOther(localId);
              f.invoiceMadeInXero({ id: LATE_ID, number: LATE_NUMBER, cents: 3_000 });
              expect((await run.comesBack()).error).not.toBeNull();
              expect(await explained(rowId)).toMatchObject({ kind: "REVERSAL_NOT_RECORDED", headline: expect.stringContaining(OTHERS_WORDS), nextStep: expect.stringContaining("Do not retry") });
            }
            expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", lastErrorCode: "REVERSAL_INVOICE_UNRECORDED", responsePayload: expect.objectContaining({ unrecordedReversalInvoiceId: LATE_ID }) });
            await expect(retry(rowId)).rejects.toMatchObject({ status: 409 });
            expect(await resolve(rowId, { reversalInvoiceNumber: LATE_NUMBER })).toMatchObject({ status: 409, text: expect.stringContaining("already on record for another failed refund") });

            expect(await resolve(rowId, answer === "none was made" ? { noReversalInvoiceMade: true } : thirtyMade())).toMatchObject({ status: 200 });
            expect(await rowOf(rowId)).toMatchObject({ ...NOTHING_NAMED, manuallyResolvedReason: REASON });
            const { closeTaskId } = (await rowOf(rowId)).requestPayload as { closeTaskId: string };
            const own = (await f.prisma.xeroObjectLink.findMany({ where: { role: "CARD_REFUND_REVERSAL_INVOICE", metadata: { path: ["closeTaskId"], equals: closeTaskId } } })).map(({ xeroObjectId }) => xeroObjectId);
            expect(own).toEqual(answer === "none was made" ? [] : [`${P}-rev`]);
          });
        });

        it("MUTATION: another run already recorded this refund's reversal: the losing run ends its row, saying Retry finishes it, and the officers are told the same", async () => {
          const rowId = await failedThirtyBesideVoidedFifty();
          const run = await stalledRun(rowId);
          await linkedByTheWorker(rowId);

          expect((await run.comesBack()).error?.name).toBe("ReversalInvoiceNotRecordedError");
          expect(await rowOf(rowId)).toMatchObject({ status: "FAILED", manuallyResolvedAt: null, completedAt: expect.any(Date), lastErrorCode: null, lastErrorMessage: "This refund's reversal invoice is already on record. Press Retry to finish this job: it makes no second invoice." });
          expect((await explained(rowId)).kind).not.toBe("RECORD_VOIDED");
          expect(alerts.mock.calls.map(([{ errorMessage }]) => errorMessage)).toEqual([expect.stringContaining("If the operation is failed and not resolved, press Retry to finish it")]);
          await retry(rowId);
          expect(await rowOf(rowId)).toMatchObject({ status: "PENDING" });
        });
      });
    });

    describe("two writers at once", () => {
      /** Wait until exactly `count` sessions are waiting on another's lock. */
      const blockedBackends = (count: number) =>
        expect.poll(async () => {
          const [{ n }] = await f.prisma.$queryRaw<Array<{ n: bigint }>>`
            SELECT count(*)::bigint AS n FROM pg_stat_activity WHERE datname = current_database() AND cardinality(pg_blocking_pids(pid)) > 0`;
          return Number(n);
        }, { timeout: 10_000 }).toBe(count);

      it("MUTATION: one officer gives the number while another says none was made: one is recorded, the other is told it changed", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const made = thirtyMade();
        let pressed!: Promise<Array<{ status: number; text: string }>>;
        await f.withFakeXero(async () => {
          await f.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            pressed = Promise.all([resolve(rowId, made), resolve(rowId, { noReversalInvoiceMade: true })]);
            await blockedBackends(2);
          }, { timeout: 20_000 });
          await pressed;
        });
        const results = await pressed;
        expect(results.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(results.find(({ status }) => status === 409)!.text).toContain(CHANGED);
        const wasMade = results[0]!.status === 200;
        expect(await reversalLinks()).toHaveLength(wasMade ? 1 : 0);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: wasMade ? 5_000 : 2_000 })]);
      });

      it("MUTATION: a Retry that ran while the officer was typing may have made the invoice: the answer is refused and nothing is recorded", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.withFakeXero(async () => {
          let pressed!: ReturnType<typeof resolve>;
          await f.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            pressed = resolve(rowId, thirtyMade());
            await blockedBackends(1);
            await tx.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "FAILED", lastErrorMessage: "Refused again", updatedAt: new Date("2026-07-01T00:05:00.000Z") } });
          }, { timeout: 20_000 });
          expect(await pressed).toMatchObject({ status: 409, text: expect.stringContaining(CHANGED) });
        });
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedAt: null });
        expect(await reversalLinks()).toEqual([]);
      });

      it("MUTATION: the claim refuses a reversal linked since the route looked", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await linkedByTheWorker(rowId);
        await expect(claimNoneMade(rowId)).rejects.toMatchObject({ status: 409, message: expect.stringContaining("already on record") });
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedAt: null });
      });

      it("MUTATION: the claim refuses a row whose queued Retry is running", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        const { buildXeroOperationRequeueCorrelationKey } = await import("@/lib/xero-operation-queue");
        const { XERO_REQUEUE_OPERATION_TYPE } = await import("@/lib/xero-hardening-shared");
        await f.prisma.xeroSyncOperation.create({
          data: { direction: "OUTBOUND", entityType: "INVOICE", operationType: XERO_REQUEUE_OPERATION_TYPE, localModel: "Payment", localId: f.paymentId, status: "RUNNING", correlationKey: buildXeroOperationRequeueCorrelationKey(rowId), startedAt: new Date("2026-06-30T00:00:00.000Z") },
        });
        await expect(claimNoneMade(rowId)).rejects.toMatchObject({ status: 409, message: expect.stringContaining(CHANGED) });
        expect(await rowOf(rowId)).toMatchObject({ manuallyResolvedAt: null });
      });

      it("MUTATION: an invoice voided in Xero after it was checked and before it was recorded counts as nothing at once", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.withFakeXero(async () => {
          let pressed!: ReturnType<typeof resolve>;
          await f.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            pressed = resolve(rowId, thirtyMade());
            await blockedBackends(1);
            thirtyMade({ status: "VOIDED" });
          }, { timeout: 20_000 });
          expect(await pressed).toMatchObject({ status: 200 });
        });
        expect(await reversalLinks()).toEqual([expect.objectContaining({ active: false })]);
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 2_000 })]);
      });

      it("MUTATION: another writer changes the row between the claim's read and its write: the write takes nothing, and nothing is recorded", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.withFakeXero(async () => {
          let pressed!: ReturnType<typeof resolve>;
          await f.prisma.$transaction(async (tx) => {
            await tx.xeroSyncOperation.update({ where: { id: rowId }, data: { status: "PENDING", updatedAt: new Date("2026-07-01T00:05:00.000Z") } });
            pressed = resolve(rowId, thirtyMade());
            await blockedBackends(1);
          }, { timeout: 20_000 });
          expect(await pressed).toMatchObject({ status: 409, text: expect.stringContaining(CHANGED) });
        });
        expect(await rowOf(rowId)).toMatchObject({ status: "PENDING", manuallyResolvedAt: null });
        expect(await reversalLinks()).toEqual([]);
      });

      it("MUTATION: an officer's answer about the voided note waits for the number, then is refused: $20 shown, $50 waiting", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.withFakeXero(async () => {
          let resolved!: ReturnType<typeof resolve>;
          let answered!: Promise<PromiseSettledResult<unknown>[]>;
          await f.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(1)`;
            resolved = resolve(rowId, thirtyMade());
            await blockedBackends(1);
            answered = Promise.allSettled([f.answer(`${P}-n50`, NEW_NOTE, { heldCents: 2_000 })]);
            await blockedBackends(2);
          }, { timeout: 20_000 });
          expect(await resolved).toMatchObject({ status: 200 });
          expect(await answered).toEqual([expect.objectContaining({ status: "rejected" })]);
        });
        expect(await f.asked()).toEqual([expect.objectContaining({ heldCents: 5_000 })]);
        expect(f.made()).toHaveLength(1);
      });

      it("MUTATION: a refund Stripe records while the number is waiting is not taken for returned money", async () => {
        const rowId = await failedThirtyBesideVoidedFifty();
        await f.withFakeXero(async () => {
          let resolved!: ReturnType<typeof resolve>;
          await f.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT 1 FROM "Payment" WHERE "id" = ${f.paymentId} FOR UPDATE`;
            resolved = resolve(rowId, thirtyMade());
            await blockedBackends(1);
            await f.cardRefund(4_000, tx);
          }, { timeout: 20_000 });
          expect(await resolved).toMatchObject({ status: 200 });
        });
        expect(await f.gap()).toMatchObject({ uncoveredCents: 9_000, awaitingOfficerCents: 5_000, cardNoteRaisableCents: 4_000 });
      });
    });
  },
);
