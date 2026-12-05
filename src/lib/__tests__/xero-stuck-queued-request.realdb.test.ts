/**
 * Real-PostgreSQL proof of #5228's repair for rows already stuck: the
 * read-only report lists every PENDING outbox row holding no request the
 * outbox can send, the owner's release moves exactly the rows reviewed, named
 * by id, to FAILED - and refuses, releasing nothing, when the rows stuck then
 * are not those ids (#5368) - and an officer's Retry then sends the document.
 *
 * What is driven through the app's own writers, and what is seeded:
 * - SEEDED: the booking history, a card refund as the webhook records it, and
 *   the one write a give-back made before #5228 (`strandAsBeforeTheFix`): the
 *   real handler saves its execution request, then the row is put back on
 *   PENDING exactly as that give-back wrote it.
 * - REAL: the refund-note enqueue (and, #5368, the booking invoice's and the
 *   group settlement invoice's; #5419, the joining fee invoice's), the outbox worker, the report and release
 *   (`xero-stuck-queued-request.ts`) and its command line, and the officer's
 *   Retry - queued by `enqueueXeroSyncOperationRetry` and drained by
 *   `processQueuedXeroOperationRetries`, as the Retry button and the cron run
 *   them - against a fake Xero (no provider call).
 *
 * Ordinary Vitest runs skip the whole file. It reuses the guarded, disposable
 * loopback PostgreSQL `concurrency-lock-races.realdb.test.ts` provisions, which
 * imports this file so CI reaches it (Sekreton's `kept-change-realdb` check runs it
 * too, #5419); it owns and cleans its own `race-5228s-`
 * fixtures.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { cleanHistories, historyNames, seedHistoryFixtures } from "./support/booking-ledger-history";
import { GROUP_CHILD_CENTS } from "./support/booking-ledger-group-history";
import { FROZEN_TEST_CLOCK_BASE_ISO } from "./helpers/clock";
import type { SuiteEnvironmentRoleDeclaration } from "./helpers/environment-role";
import { assertSafeRaceDbUrl } from "./support/race-db-url";
import {
  drainOfficerRetries,
  fakeXero,
  officerRetry,
  paidCardBooking,
  queuedGroupSettlementInvoice,
  queueRefundNote,
  recordCardRefund,
  runOutboxRow,
  strandAsBeforeTheFix,
  type SentDocument,
} from "./support/xero-queued-request-fixtures";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

const PREFIX = "race-5228s-";
const names = historyNames(PREFIX);
const PRICE = 20_000;
const RELEASED_AT = new Date("2026-07-01T01:00:00.000Z");

let prisma: PrismaClient;
let stuck: typeof import("@/lib/xero-stuck-queued-request");

const ROW_FIELDS = {
  status: true, requestPayload: true, responsePayload: true, idempotencyKey: true, correlationKey: true, xeroObjectId: true,
  startedAt: true, completedAt: true, lastErrorCode: true, manuallyResolvedAt: true,
} as const;
const readRow = (id: string) => prisma.xeroSyncOperation.findUniqueOrThrow({ where: { id }, select: ROW_FIELDS });

/** Only this suite's rows: the report reads the whole table, which other suites share. */
async function reported() {
  return (await stuck.findStuckQueuedRequestRows(prisma)).filter((row) => row.localId?.startsWith(PREFIX));
}

/**
 * Release `ids`. The release compares against every releasable row in the
 * table (#5368), so first prove no other suite left one behind: a stray row
 * would refuse the release for a reason this suite does not test.
 */
async function release(ids: readonly string[]) {
  const foreign = (await stuck.findStuckQueuedRequestRows(prisma)).filter((row) => row.releasable && !row.localId?.startsWith(PREFIX));
  expect(foreign, "another suite left a releasable stuck row in the shared database").toEqual([]);
  return stuck.releaseReviewedStuckQueuedRequestRows(prisma, ids, RELEASED_AT);
}

let sequence = 0;
let role: SuiteEnvironmentRoleDeclaration | undefined;

(RUN ? describe : describe.skip)(
  "Xero outbox rows stuck without a queued request are listed, released for an officer and retried - real PostgreSQL (#5228)",
  { timeout: 180_000 },
  () => {
    beforeAll(async () => {
      assertSafeRaceDbUrl(RACE_DB_URL, "Stuck queued-request report and release (#5228)");
      process.env.DATABASE_URL = RACE_DB_URL;
      ({ prisma } = await import("@/lib/prisma"));
      stuck = await import("@/lib/xero-stuck-queued-request");
      await cleanHistories(prisma, PREFIX);
      await seedHistoryFixtures(prisma, PREFIX);
    }, 120_000);

    const sent: SentDocument[] = [];
    const refuse = new Map<string, () => Error>();
    beforeEach(async () => {
      vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO));
      sent.length = 0;
      refuse.clear();
      await fakeXero(PREFIX, sent, refuse);
    });

    afterEach(async () => {
      role?.restore();
      role = undefined;
      vi.restoreAllMocks();
      vi.setSystemTime(new Date(FROZEN_TEST_CLOCK_BASE_ISO));
      await prisma.xeroObjectLink.deleteMany({ where: { localId: { startsWith: PREFIX } } });
      await prisma.xeroSyncOperation.deleteMany({ where: { OR: [{ localId: { startsWith: PREFIX } }, { correlationKey: { contains: PREFIX } }] } });
    });

    afterAll(async () => {
      if (prisma) await cleanHistories(prisma, PREFIX);
    }, 120_000);

    /** A paid booking whose $50 refund note a pre-#5228 give-back left stuck. */
    async function stuckRefundNote() {
      const { paymentId, invoiceRow } = await paidCardBooking(prisma, names, `${PREFIX}b${++sequence}`, PRICE);
      expect(await runOutboxRow(prisma, invoiceRow, PREFIX)).toMatchObject({ succeeded: 1 });
      await recordCardRefund(prisma, paymentId, 5_000, "a");
      const noteRow = await queueRefundNote(paymentId, 5_000);
      await strandAsBeforeTheFix(prisma, noteRow, refuse, "createCreditNotes", PREFIX);
      sent.length = 0;
      return { paymentId, invoiceRow, noteRow };
    }

    it("the outbox never scans a stuck row and counts it; the report lists it and nothing else, and changes nothing", async () => {
      const { paymentId, invoiceRow, noteRow } = await stuckRefundNote();
      const before = await readRow(noteRow);

      expect(await runOutboxRow(prisma, noteRow, PREFIX)).toEqual({ found: 0, processed: 0, succeeded: 0, failed: 0, skipped: 0, unclaimableRequest: 1 });
      expect(sent).toEqual([]);

      // Not listed: the SUCCEEDED invoice row (its execution request is history), a
      // stuck-shaped row an officer resolved, and one a run holds.
      const resolved = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: paymentId, status: "PENDING",
          queueType: "REFUND_CREDIT_NOTE", requestPayload: before.requestPayload!, manuallyResolvedAt: new Date("2026-06-30T00:00:00.000Z"),
        },
      });
      const running = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: paymentId, status: "RUNNING",
          startedAt: new Date(), queueType: "REFUND_CREDIT_NOTE", requestPayload: before.requestPayload!,
        },
      });
      expect(await reported()).toEqual([
        { id: noteRow, queueType: "REFUND_CREDIT_NOTE", localModel: "Payment", localId: paymentId, createdAt: expect.any(Date), releasable: true },
      ]);
      expect((await reported()).map((row) => row.id)).not.toContain(invoiceRow);
      expect(await readRow(noteRow)).toEqual(before);
      expect(await readRow(resolved.id)).toMatchObject({ status: "PENDING" });
      expect(await readRow(running.id)).toMatchObject({ status: "RUNNING" });
    });

    it("MUTATION: stuck rows queued ahead never hold up the work behind them, even for a single-row kick", async () => {
      const { paymentId, invoiceRow } = await paidCardBooking(prisma, names, `${PREFIX}b${++sequence}`, PRICE);
      // Eleven rows a give-back left stuck, older than anything else queued: more than a default batch of ten.
      const stuckRows = await Promise.all(Array.from({ length: 11 }, (_, index) => prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: paymentId, status: "PENDING",
          queueType: "REFUND_CREDIT_NOTE", requestPayload: { creditNotes: [{ total: 1 }], allocation: { invoiceId: "inv-x", amount: 1 } },
          createdAt: new Date(Date.UTC(2000, 0, 1, 0, 0, index)),
        },
      })));

      expect(await runOutboxRow(prisma, invoiceRow, PREFIX)).toEqual({ found: 1, processed: 1, succeeded: 1, failed: 0, skipped: 0, unclaimableRequest: 11 });
      expect(sent).toEqual([{ operation: "createInvoices", cents: PRICE }]);
      expect(await prisma.xeroSyncOperation.count({ where: { id: { in: stuckRows.map((row) => row.id) }, status: "PENDING", startedAt: null } })).toBe(11);
    });

    it("release moves exactly the reviewed row to FAILED and keeps everything else on it; a second release changes nothing; an officer's Retry sends the note once", async () => {
      const { noteRow } = await stuckRefundNote();
      const before = await readRow(noteRow);
      expect((await reported()).map((row) => row.id)).toEqual([noteRow]);

      expect(await release([noteRow])).toEqual({ released: [noteRow] });
      const released = await readRow(noteRow);
      expect(released).toEqual({
        ...before,
        status: "FAILED",
        completedAt: RELEASED_AT,
        lastErrorCode: "QUEUED_REQUEST_RELEASED",
      });
      expect(sent).toEqual([]);
      expect(await reported()).toEqual([]);

      // Repeat: the row is no longer PENDING, so the release is refused and it is left as it is.
      expect(await release([noteRow])).toEqual({ refused: "list-differs", unreviewed: [], noLongerReleasable: [noteRow] });
      expect(await readRow(noteRow)).toEqual(released);

      // The officer's Retry, queued and drained as the button and the cron run it.
      expect(await officerRetry(noteRow, names.officerId)).toMatchObject({ succeeded: 1, failed: 0 });
      expect(sent).toEqual([{ operation: "createCreditNotes", cents: 5_000 }]);
      // And a second drain, or the outbox, sends nothing more.
      expect(await drainOfficerRetries()).toMatchObject({ succeeded: 0 });
      expect(sent).toHaveLength(1);
    });

    // #5368: release, then an officer's Retry, for an invoice row of more queue types. The Retry's route differs by
    // type and each is pinned as it is: a booking invoice and (#5419) a joining fee invoice are created by the retry
    // itself; a group settlement invoice goes back to the outbox with a request it can claim, and the next pass creates it.

    /**
     * Strand `operationId` at its invoice create as a pre-#5228 give-back did, release it, and have an officer Retry
     * it. `sentBy` says which run creates the one invoice.
     */
    async function releasedThenRetriedOnce(operationId: string, expected: { queueType: string; cents: number; sentBy: "the retry" | "the next outbox pass"; queued?: Record<string, unknown> }) {
      await strandAsBeforeTheFix(prisma, operationId, refuse, "createInvoices", PREFIX);
      expect(sent).toEqual([]);
      const before = await readRow(operationId);
      expect(await reported()).toEqual([expect.objectContaining({ id: operationId, queueType: expected.queueType, releasable: true })]);

      expect(await release([operationId])).toEqual({ released: [operationId] });
      expect(await readRow(operationId)).toEqual({ ...before, status: "FAILED", completedAt: RELEASED_AT, lastErrorCode: "QUEUED_REQUEST_RELEASED" });
      expect(sent).toEqual([]);

      expect(await officerRetry(operationId, names.officerId)).toMatchObject({ succeeded: 1, failed: 0 });
      const oneInvoice = [{ operation: "createInvoices", cents: expected.cents }];
      if (expected.sentBy === "the next outbox pass") {
        // Queued again, not sent: PENDING, unclaimed, holding the queued request in place of the execution request.
        expect(sent).toEqual([]);
        const queued = await readRow(operationId);
        expect(queued).toMatchObject({ status: "PENDING", startedAt: null, completedAt: null, lastErrorCode: null });
        expect(queued.requestPayload).toEqual(expected.queued);
        expect(await runOutboxRow(prisma, operationId, PREFIX)).toMatchObject({ processed: 1, succeeded: 1, failed: 0 });
      }
      expect(sent).toEqual(oneInvoice);
      expect(await readRow(operationId)).toMatchObject({ status: "SUCCEEDED", xeroObjectId: expect.any(String), lastErrorCode: null });

      // And a second drain, or the outbox, sends nothing more.
      expect(await drainOfficerRetries()).toMatchObject({ succeeded: 0 });
      expect(await runOutboxRow(prisma, operationId, PREFIX)).toMatchObject({ found: 0, processed: 0 });
      expect(sent).toEqual(oneInvoice);
      expect(await reported()).toEqual([]);
    }

    it("a stuck booking invoice row is released, and an officer's Retry sends the invoice once", async () => {
      const { invoiceRow } = await paidCardBooking(prisma, names, `${PREFIX}b${++sequence}`, PRICE);
      await releasedThenRetriedOnce(invoiceRow, { queueType: "BOOKING_INVOICE", cents: PRICE, sentBy: "the retry" });
    });

    // #5419: the joining fee row's Retry sends the amount the row was queued with, never the club's current setting.
    // Here the member's type has no joining fee configured: the $75.00 is the officer's entered amount. Before the fix
    // the Retry re-read the configured fee, found none, sent nothing, reported success and left the row FAILED.
    it("a stuck joining fee invoice row is released, and an officer's Retry sends the invoice once", async () => {
      const { enqueueXeroEntranceFeeInvoiceOperation } = await import("@/lib/xero-operation-outbox");
      const feeRow = (await enqueueXeroEntranceFeeInvoiceOperation(names.memberId, { amountCents: 7_500 })).queueOperationId!;
      expect(feeRow).toEqual(expect.any(String));
      await releasedThenRetriedOnce(feeRow, { queueType: "ENTRANCE_FEE_INVOICE", cents: 7_500, sentBy: "the retry" });
    });

    it("with a different joining fee configured for the member's type, an officer's Retry still sends the amount and narration the row was queued with", async () => {
      const { resolveMemberJoiningFeeClassification } = await import("@/lib/joining-fee");
      const { enqueueXeroEntranceFeeInvoiceOperation } = await import("@/lib/xero-operation-outbox");
      const { membershipTypeId } = await resolveMemberJoiningFeeClassification(names.memberId);
      expect(membershipTypeId, "the member resolves to a membership type").toEqual(expect.any(String));
      const narration = "Joining fee as agreed by the committee";
      const feeRow = (await enqueueXeroEntranceFeeInvoiceOperation(names.memberId, { amountCents: 7_500, description: narration })).queueOperationId!;
      // Configured after the row was queued, as a fee change between the failure and the Retry would be.
      const configured = await prisma.joiningFee.create({
        data: { membershipTypeId: membershipTypeId!, ageTier: null, amountCents: 12_000, effectiveFrom: new Date("2026-01-01T00:00:00.000Z") },
      });
      try {
        await releasedThenRetriedOnce(feeRow, { queueType: "ENTRANCE_FEE_INVOICE", cents: 7_500, sentBy: "the retry" });
        const sentRequest = (await readRow(feeRow)).requestPayload as { invoices: Array<{ lineItems: Array<{ description?: string }> }> };
        expect(sentRequest.invoices[0]!.lineItems[0]!.description).toBe(narration);
        expect(await prisma.xeroSyncOperation.count({ where: { localId: names.memberId, entityType: "INVOICE", operationType: "CREATE" } })).toBe(1);
      } finally {
        await prisma.joiningFee.delete({ where: { id: configured.id } });
      }
    });

    it("a stuck group settlement invoice row is released, an officer's Retry queues it again with a request the outbox can claim, and the next pass sends the invoice once", async () => {
      const { g, groupRow, role: declared } = await queuedGroupSettlementInvoice(prisma, names, PREFIX, `g${++sequence}`);
      role = declared;
      await releasedThenRetriedOnce(groupRow, {
        queueType: "GROUP_SETTLEMENT_INVOICE", cents: GROUP_CHILD_CENTS * 2, sentBy: "the next outbox pass",
        queued: { queueType: "GROUP_SETTLEMENT_INVOICE", settlementId: g.settlement },
      });
    });

    // #5368: --release takes the reviewed ids and refuses unless they are exactly the releasable rows now.

    it("a row stranded between the review and the release refuses the release, and nothing is released", async () => {
      const first = await stuckRefundNote();
      const reviewed = (await reported()).map((row) => row.id);
      expect(reviewed).toEqual([first.noteRow]);
      // Stranded after the review, as an old build might during a blue-green overlap.
      const late = await stuckRefundNote();
      const before = await Promise.all([first.noteRow, late.noteRow].map(readRow));

      expect(await release(reviewed)).toEqual({ refused: "list-differs", unreviewed: [late.noteRow], noLongerReleasable: [] });
      expect(await Promise.all([first.noteRow, late.noteRow].map(readRow))).toEqual(before);
    });

    it("MUTATION: a reviewed row that is no longer stuck - claimed, resolved, or its request changed - refuses the release, and nothing is released", async () => {
      for (const change of [
        { status: "RUNNING", startedAt: new Date() },
        { manuallyResolvedAt: new Date() },
        { requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5_000 } },
      ] satisfies Prisma.XeroSyncOperationUpdateInput[]) {
        const kept = await stuckRefundNote();
        const changed = await stuckRefundNote();
        const reviewed = (await reported()).map((row) => row.id).sort();
        expect(reviewed).toEqual([kept.noteRow, changed.noteRow].sort());
        await prisma.xeroSyncOperation.update({ where: { id: changed.noteRow }, data: change });
        const before = await Promise.all([kept.noteRow, changed.noteRow].map(readRow));

        expect(await release(reviewed)).toEqual({ refused: "list-differs", unreviewed: [], noLongerReleasable: [changed.noteRow] });
        expect(await Promise.all([kept.noteRow, changed.noteRow].map(readRow))).toEqual(before);
        await prisma.xeroSyncOperation.deleteMany({ where: { id: { in: [kept.noteRow, changed.noteRow] } } });
      }
    });

    it("the reviewed ids, when they are exactly the stuck rows, release exactly those rows", async () => {
      const rows = [await stuckRefundNote(), await stuckRefundNote(), await stuckRefundNote()].map((row) => row.noteRow);
      const reviewed = (await reported()).map((row) => row.id);
      expect([...reviewed].sort()).toEqual([...rows].sort());
      const before = await Promise.all(rows.map(readRow));

      const outcome = await release([...reviewed].reverse());
      expect("released" in outcome && [...outcome.released].sort()).toEqual([...rows].sort());
      expect(await Promise.all(rows.map(readRow))).toEqual(
        before.map((row) => ({ ...row, status: "FAILED", completedAt: RELEASED_AT, lastErrorCode: "QUEUED_REQUEST_RELEASED" })),
      );
      expect(sent).toEqual([]);
    });

    it("MUTATION: a reviewed row changed after the release read it, before it wrote, rolls the whole release back", async () => {
      const kept = await stuckRefundNote();
      const raced = await stuckRefundNote();
      const reviewed = [kept.noteRow, raced.noteRow];
      const before = await readRow(kept.noteRow);
      // The resolve commits on its own connection between the release's read and its write.
      const racing: Pick<PrismaClient, "$transaction"> = {
        $transaction: ((fn: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
          prisma.$transaction((tx) =>
            fn(new Proxy(tx, {
              get: (target, key) => key !== "xeroSyncOperation" ? Reflect.get(target, key) : {
                ...target.xeroSyncOperation,
                findMany: async (args: Prisma.XeroSyncOperationFindManyArgs) => {
                  const read = await target.xeroSyncOperation.findMany(args);
                  await prisma.xeroSyncOperation.update({ where: { id: raced.noteRow }, data: { manuallyResolvedAt: new Date() } });
                  return read;
                },
                updateMany: (args: Prisma.XeroSyncOperationUpdateManyArgs) => target.xeroSyncOperation.updateMany(args),
              },
            })),
          )) as PrismaClient["$transaction"],
      };

      expect(await stuck.releaseReviewedStuckQueuedRequestRows(racing, reviewed, RELEASED_AT)).toEqual({ refused: "changed-during-release" });
      expect(await readRow(kept.noteRow)).toEqual(before);
      expect(await readRow(raced.noteRow)).toMatchObject({ status: "PENDING", manuallyResolvedAt: expect.any(Date) });
    });

    it("MUTATION: the report's printed --release command names exactly the rows the release accepts, claimed rows left out", async () => {
      const notes = [await stuckRefundNote(), await stuckRefundNote()];
      // Stuck but claimed by a run: stuck by STUCK_WHERE, not releasable by RELEASABLE_WHERE.
      const claimed = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: notes[0]!.paymentId, status: "PENDING",
          startedAt: new Date(), queueType: "REFUND_CREDIT_NOTE", requestPayload: (await readRow(notes[0]!.noteRow)).requestPayload!,
        },
      });
      expect((await reported()).map((row) => row.id).sort()).toEqual([...notes.map((note) => note.noteRow), claimed.id].sort());

      const out: string[] = [];
      const io = { db: prisma, now: () => RELEASED_AT, out: (text: string) => void out.push(text), err: (text: string) => void out.push(`ERR ${text}`) };
      expect(await stuck.runStuckQueuedRequestReportCli([], io)).toBe(0);
      const command = out.find((line) => line.startsWith("pnpm run xero:stuck-queued-report --release "));
      const printedIds = command!.replace("pnpm run xero:stuck-queued-report --release ", "").split(" ");

      const outcome = await release(printedIds);
      expect(outcome).toEqual({ released: printedIds });
      expect([...printedIds].sort()).toEqual(notes.map((note) => note.noteRow).sort());
      expect((await readRow(claimed.id)).status).toBe("PENDING");
    });

    it("the command line reports without changing anything and prints the --release command for exactly those rows; --release takes them and nothing else", async () => {
      const { noteRow, paymentId } = await stuckRefundNote();
      // Stuck but claimed by a run: listed and marked, never in the command, never blocking it.
      const claimed = await prisma.xeroSyncOperation.create({
        data: {
          direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "CREATE", localModel: "Payment", localId: paymentId, status: "PENDING",
          startedAt: new Date(), queueType: "REFUND_CREDIT_NOTE", requestPayload: (await readRow(noteRow)).requestPayload!,
        },
      });
      const out: string[] = [];
      const io = { db: prisma, now: () => RELEASED_AT, out: (text: string) => void out.push(text), err: (text: string) => void out.push(`ERR ${text}`) };

      expect(await stuck.runStuckQueuedRequestReportCli([], io)).toBe(0);
      expect(out.join("\n")).toContain(noteRow);
      expect(out.find((line) => line.startsWith(claimed.id))).toMatch(/claimed by a run: not released by this command/);
      expect((await readRow(noteRow)).status).toBe("PENDING");
      const command = out.find((line) => line.startsWith("pnpm run xero:stuck-queued-report --release "));
      expect(command).toBeDefined();
      const printedArgs = command!.replace("pnpm run xero:stuck-queued-report ", "").split(" ");
      expect(printedArgs).toEqual(["--release", noteRow]);

      // Refused, changing nothing: a mistyped flag, --release with no ids, ids without --release.
      for (const argv of [["--relase"], ["--release"], [noteRow]]) {
        out.length = 0;
        expect(await stuck.runStuckQueuedRequestReportCli(argv, io)).toBe(1);
        expect((await readRow(noteRow)).status).toBe("PENDING");
      }
      expect(out.join("\n")).toMatch(/only with --release/);

      out.length = 0;
      expect(await stuck.runStuckQueuedRequestReportCli(["--release"], io)).toBe(1);
      expect(out.join("\n")).toMatch(/needs the ids of the rows you reviewed.*--release <id> <id>/);

      // A different list is refused and named.
      out.length = 0;
      expect(await stuck.runStuckQueuedRequestReportCli(["--release", "not-a-row"], io)).toBe(1);
      expect(out.join("\n")).toContain(`not reviewed: ${noteRow}`);
      expect(out.join("\n")).toContain("not releasable now: not-a-row");
      expect((await readRow(noteRow)).status).toBe("PENDING");

      // The printed command, as copied.
      out.length = 0;
      expect(await stuck.runStuckQueuedRequestReportCli(printedArgs, io)).toBe(0);
      expect(out.join("\n")).toMatch(/Released 1 row\(s\) to FAILED/);
      expect((await readRow(noteRow)).status).toBe("FAILED");
      expect((await readRow(claimed.id)).status).toBe("PENDING");
    });
  },
);
