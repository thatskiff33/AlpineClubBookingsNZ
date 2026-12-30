import type { Prisma, XeroSyncOperation } from "@prisma/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { matchesWhere } from "./support/prisma-where";

type Row = Record<string, unknown> & { id: string };

const store = vi.hoisted(() => ({
  operations: [] as Record<string, unknown>[],
  links: [] as Record<string, unknown>[],
  locked: [] as string[],
  /** Runs once the keys are held, as a writer that got there first would have. */
  whileWaiting: null as null | (() => void),
  /** Thrown once the transaction's work is done, as a commit whose answer was lost. */
  atCommit: null as null | Error,
  /** Runs once, as a transaction has committed. */
  afterWork: null as null | (() => void),
  /** The next read of one row outside a transaction fails. */
  unreadable: false,
}));

vi.mock("@/lib/prisma", () => {
  const match = (rows: Record<string, unknown>[], where: Record<string, unknown>) => rows.filter((row) => matchesWhere(row, where));
  const prisma = {
    $transaction: async (run: (tx: unknown) => unknown) => {
      const answer = await run(prisma);
      if (store.atCommit) throw store.atCommit;
      store.afterWork?.();
      store.afterWork = null;
      return answer;
    },
    $executeRaw: async (_sql: unknown, _namespace: string, key: string) => {
      store.locked.push(key);
      store.whileWaiting?.();
      store.whileWaiting = null;
    },
    bookingModification: { findMany: async () => ["mod_1", "mod_2"].map((id) => ({ id, priceDiffCents: 4500, changeFeeCents: 0 })) },
    manualRefundTask: { findMany: async () => [] },
    paymentTransaction: { findMany: async () => [] },
    xeroObjectLink: { findMany: async ({ where }: { where: Record<string, unknown> }) => match(store.links, where) },
    xeroSyncOperation: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => match(store.operations, where),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        if (store.unreadable) {
          store.unreadable = false;
          throw new Error("The connection was lost");
        }
        return match(store.operations, where)[0] ?? null;
      },
      updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
        const rows = match(store.operations, where);
        rows.forEach((row) => Object.assign(row, data));
        return { count: rows.length };
      },
    },
  };
  return { prisma };
});

import { XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE } from "@/lib/xero-operation-error-codes";
import { readCreateSendingStamp, readSupplementaryInvoiceAttempts, unansweredSend } from "@/lib/xero-supplementary-invoice-attempts";
import { CLAIM_ENDED_REASON, GATE_NOT_PASSED_REASON, MAY_BE_IN_XERO_REASON, RETRY_BESIDE_OFFICER_MARKED_REASON } from "@/lib/xero-supplementary-invoice-refusals";
import { onlyWhileXeroKnowsKey, passSupplementaryInvoiceSendGate, sendThroughSupplementaryInvoiceGate, storedSendOfQueuedRow, SupplementaryInvoiceSendStoppedError, unsentStamp, type KeyClock } from "@/lib/xero-supplementary-invoice-send-gate";
import { xeroSyncErrorFields } from "@/lib/xero-sync-error-text";

const STARTED = new Date("2026-07-01T00:00:00.000Z");
const EARLIER = new Date("2026-06-30T00:00:00.000Z");
const claim = { id: "op_mine", startedAt: STARTED };
const stamp = (over: Record<string, unknown> = {}) => ({
  createSending: { claimStartedAt: EARLIER.toISOString(), sentAt: EARLIER.toISOString(), firstSentAt: EARLIER.toISOString(), keyFirstUsedAt: null, earlierSendUnanswered: false, key: "k", cents: 9000, billedChangeIds: ["mod_1"], ...over },
});
/** The claimed row's own stamp before its gate: its key is the one about to go, and nothing of it was sent. */
const myStamp = (over: Record<string, unknown> = {}) => stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt: null, key: "op_mine", ...over });
const body = { invoices: [{ total: 90 }], invoicesStoredAsSent: true };

function row(id: string, over: Record<string, unknown> = {}): Row {
  return {
    id, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: "mod_1", queueType: null,
    status: "RUNNING", correlationKey: id, startedAt: STARTED, completedAt: null, manuallyResolvedAt: null, requestPayload: null, responsePayload: null, lastErrorCode: null, xeroObjectId: null, ...over,
  };
}
/** What the gate answers where Xero never heard this key before. */
const GO = { firstUsedAt: null, unanswered: false };
/** What it answers where a send under this key got no answer, and Xero first heard the key then. */
const again = (firstUsedAt: string) => ({ firstUsedAt, unanswered: true });
const minutesAgo = (minutes: number) => new Date(STARTED.getTime() - minutes * 60_000);
const mine = () => store.operations.find((operation) => operation.id === "op_mine")!;
const pass = (over: Partial<Parameters<typeof passSupplementaryInvoiceSendGate>[0]> = {}) =>
  passSupplementaryInvoiceSendGate({ claim, key: "op_mine", bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null, ...over });

/** ALP-1125 (`INV-PAY-183`): the last question before a supplementary invoice goes to Xero. */
describe("passSupplementaryInvoiceSendGate (ALP-1125)", () => {
  beforeEach(() => {
    store.operations = [row("op_mine", { requestPayload: { ...body, ...myStamp() } })];
    store.links = [];
    store.locked = [];
    store.whileWaiting = null;
    store.atCommit = null;
  });

  it("MUTATION: a wait for the keys that timed out is a stop in plain words, and speaks for this try only", async () => {
    store.whileWaiting = () => {
      throw new Error("Transaction API error: Unable to start a transaction in the given time.");
    };
    const stopped = await pass().catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(SupplementaryInvoiceSendStoppedError);
    const recorded = xeroSyncErrorFields(stopped);
    expect(recorded).toEqual({ lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE, lastErrorMessage: GATE_NOT_PASSED_REASON });
    expect(recorded.lastErrorMessage).toContain("this try sent nothing");
    expect(recorded.lastErrorMessage).toContain("If an earlier try of this operation got no answer from Xero, its invoice may be there: check Xero first.");
    expect(CLAIM_ENDED_REASON).toContain("this try sent nothing. If an earlier try of this operation got no answer from Xero, its invoice may be there: check Xero first.");
    expect(readCreateSendingStamp(mine().requestPayload)?.sentAt).toBeNull();
  });

  it("MUTATION: a failure as the gate commits is never called not sent", async () => {
    store.atCommit = new Error("The connection was lost");
    await expect(pass()).rejects.toBe(store.atCommit);
  });

  it("MUTATION: takes every billed change's key sorted, and writes the send on the row before it answers", async () => {
    await expect(pass({ billedChangeIds: ["mod_2", "mod_1", "mod_2"] })).resolves.toEqual(GO);
    expect(store.locked).toEqual(["mod_1", "mod_2"]);
    const sentAt = new Date().toISOString();
    expect(mine().requestPayload).toEqual({ ...body, ...myStamp({ sentAt, firstSentAt: sentAt }) });
  });

  describe("a mark on another amount for the same change, made since an officer's Retry claimed its row (ALP-1258)", () => {
    const retrying = { supplementaryRetry: { sourceId: "op_queued", cents: 12_000, billedChangeIds: ["mod_1"], repeatsUnansweredSend: false } };
    beforeEach(() => {
      store.operations.push(row("op_marked", { status: "FAILED", replayable: false }));
    });

    it("MUTATION: stops that Retry, and names the marked operation", async () => {
      mine().requestPayload = { ...body, ...retrying, ...myStamp() };
      await expect(pass()).rejects.toThrow(RETRY_BESIDE_OFFICER_MARKED_REASON("op_marked"));
      expect(readCreateSendingStamp(mine().requestPayload)?.sentAt).toBeNull();
    });

    it("MUTATION: one that repeats a send Xero never answered is stopped for that send first", async () => {
      mine().requestPayload = { ...body, ...retrying, ...myStamp({ firstSentAt: minutesAgo(4).toISOString(), earlierSendUnanswered: true }) };
      await expect(pass()).rejects.toThrow(MAY_BE_IN_XERO_REASON("op_mine"));
    });

    it("MUTATION: an invoice that was only queued still goes", async () => {
      await expect(pass()).resolves.toEqual(GO);
    });
  });

  it("MUTATION: keeps when the row first went out unanswered", async () => {
    const firstSentAt = minutesAgo(4).toISOString();
    mine().requestPayload = myStamp({ firstSentAt, earlierSendUnanswered: true });
    await expect(pass()).resolves.toEqual(again(firstSentAt));
    expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: new Date().toISOString(), firstSentAt, earlierSendUnanswered: true } });
  });

  it.each([
    ["was reset as stale", { status: "FAILED", lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE }],
    ["was reset and claimed again by another run", { startedAt: new Date(STARTED.getTime() + 1) }],
  ])("MUTATION: a run whose row %s sends nothing and writes nothing", async (_which, over) => {
    Object.assign(mine(), over);
    const before = structuredClone(mine());
    await expect(pass()).rejects.toThrow(SupplementaryInvoiceSendStoppedError);
    expect(mine()).toEqual(before);
  });

  it.each([
    ["the run holds a sent stamp of its own", stamp({ claimStartedAt: STARTED.toISOString(), sentAt: STARTED.toISOString() })],
    ["the previous version runs it, with its body stored", body],
    ["the previous version runs a row this one stamped under an earlier claim", { ...body, ...stamp() }],
  ])("MUTATION: another attempt is at Xero now: %s", async (_which, requestPayload) => {
    store.operations.push(row("op_other", { requestPayload }));
    await expect(pass()).rejects.toThrow("already on its way (operation op_other)");
    expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: null } });
  });

  it("another attempt that has not been let through is left to its own gate", async () => {
    store.operations.push(
      row("op_claimed", { requestPayload: { supplementaryRetry: { sourceId: "op_q", cents: 9000, billedChangeIds: ["mod_1"] } } }),
      row("op_before_its_gate", { requestPayload: { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt: null }) } }),
      row("op_queued", { status: "PENDING", startedAt: null }),
      row("op_given_back_after_a_refusal", { status: "PENDING", startedAt: null, requestPayload: stamp({ sentAt: null, firstSentAt: null, keyFirstUsedAt: EARLIER.toISOString() }) }),
    );
    await expect(pass()).resolves.toEqual(GO);
  });

  it("MUTATION: an invoice that landed while the keys were waited for stops it, and one voided in Xero does not", async () => {
    const link = (metadata: unknown) => ({ localModel: "BookingModification", localId: "mod_1", xeroObjectType: "INVOICE", role: "SUPPLEMENTARY_INVOICE", active: true, xeroObjectId: "inv_1", metadata });
    store.whileWaiting = () => { store.links = [link(null)]; };
    await expect(pass()).rejects.toThrow("already in Xero");
    await expect(pass({ billedChangeIds: ["mod_1", "mod_2"] })).rejects.toThrow("may cover only part of it");
    await expect(pass()).rejects.not.toThrow("may cover only part of it");
    store.links = [link({ status: "VOIDED" })];
    await expect(pass()).resolves.toEqual(GO);
  });

  it("MUTATION: a combined invoice on another change stops the change it bills", async () => {
    store.operations.push(row("op_combined", { localId: "mod_2", requestPayload: { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: STARTED.toISOString(), billedChangeIds: ["mod_1", "mod_2"] }) } }));
    await expect(pass()).rejects.toThrow("already on its way (operation op_combined)");
  });

  it.each([
    ["was reset as stale after its send", { completedAt: STARTED, lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE }, true],
    ["ran 14 minutes before its own timeout overwrote the reset's code", { startedAt: EARLIER, completedAt: new Date(EARLIER.getTime() + 14 * 60_000), lastErrorCode: "TIMEOUT" }, true],
    ["ran 14 minutes before its own stop overwrote the reset's code", { startedAt: EARLIER, completedAt: new Date(EARLIER.getTime() + 14 * 60_000), lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE }, true],
    ["was resolved by an officer since", { completedAt: STARTED, lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, manuallyResolvedAt: STARTED }, true],
    ["failed a day ago, inside Xero's own six minutes (ALP-1154)", { startedAt: EARLIER, completedAt: new Date(EARLIER.getTime() + 5 * 60_000), lastErrorCode: "TIMEOUT" }, true],
    ["was refused by Xero, however long it ran", { startedAt: EARLIER, completedAt: STARTED, lastErrorCode: "400", responsePayload: { response: { statusCode: 400 } } }, false],
    ["never got a connection to Xero (item 9)", { startedAt: EARLIER, completedAt: STARTED, lastErrorCode: "UNKNOWN", responsePayload: JSON.stringify({ response: { statusCode: 0, body: "connect ECONNREFUSED 127.0.0.1:443" } }) }, false],
    ["lost its connection once the request had gone", { startedAt: EARLIER, completedAt: STARTED, lastErrorCode: "UNKNOWN", responsePayload: JSON.stringify({ response: { statusCode: 0, body: "socket hang up" } }) }, true],
  ])("MUTATION: another attempt that %s", async (_which, over, stops) => {
    for (const requestPayload of [{ ...body, ...stamp() }, body]) {
      store.operations = [row("op_mine", { requestPayload: body }), row("op_slow", { status: "FAILED", requestPayload, ...over })];
      if (stops) await expect(pass()).rejects.toThrow(/may already be in Xero.*op_slow|op_slow.*may already be in Xero/);
      else await expect(pass()).resolves.toEqual(GO);
    }
  });

  it.each([
    ["its own claim says it was kept back", { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt: null }) }, false],
    ["an earlier claim was kept back, and this one was lost before it stored a body", stamp({ sentAt: null, firstSentAt: null }), false],
    ["an earlier claim was kept back, and the previous version then ran it with its body stored", { ...body, ...stamp({ sentAt: null, firstSentAt: null }) }, true],
  ])("MUTATION: a row reset as stale may be in Xero only where a send of it can have gone out: %s", async (_which, requestPayload, stops) => {
    store.operations.push(row("op_reset", { status: "FAILED", completedAt: STARTED, lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, requestPayload }));
    if (stops) await expect(pass()).rejects.toThrow(/may already be in Xero.*op_reset|op_reset.*may already be in Xero/);
    else await expect(pass()).resolves.toEqual(GO);
  });

  /** ALP-1154: Xero forgets a key 6 minutes after its first call; this version leaves one of them spare. */
  describe("a send Xero never answered, by its key", () => {
    const unanswered = (minutes: number, over: Record<string, unknown> = {}) => {
      const sent = minutesAgo(minutes);
      const at = sent.toISOString();
      const key = (over.correlationKey as string | undefined) ?? "op_lost";
      return row("op_lost", { status: "FAILED", startedAt: sent, completedAt: sent, lastErrorCode: "TIMEOUT", requestPayload: { ...body, ...stamp({ claimStartedAt: at, sentAt: at, firstSentAt: at, key }) }, ...over });
    };

    it("MUTATION: another key's stops it however short a time ago it went", async () => {
      store.operations.push(unanswered(0));
      await expect(pass()).rejects.toThrow(/op_lost.*may already be in Xero/);
      expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: null } });
    });

    it("MUTATION: this key's may go again for 5 minutes, and the sender is told since when Xero has known it", async () => {
      store.operations.push(unanswered(4.99, { correlationKey: "op_mine" }), unanswered(2, { id: "op_lost_again", correlationKey: "op_mine" }));
      await expect(pass()).resolves.toEqual(again(minutesAgo(4.99).toISOString()));
    });

    it("MUTATION: this key's stops it from 5 minutes on, with the way out", async () => {
      store.operations.push(unanswered(5, { correlationKey: "op_mine" }));
      await expect(pass()).rejects.toThrow(/op_lost.*press Mark non-replayable on every failed operation for this booking change.* Then check Xero and raise by hand only what is missing for this booking change\. Once the full amount is billed, mark every failed operation for this booking change resolved\./);
    });

    it.each([
      ["waits in the queue again", { status: "PENDING", startedAt: null, completedAt: null, lastErrorCode: null }, /already on its way \(operation op_lost\)/],
      ["is claimed again and not yet through its own gate", { status: "RUNNING", startedAt: STARTED, completedAt: null, lastErrorCode: null,
        requestPayload: { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt: minutesAgo(1).toISOString(), earlierSendUnanswered: true, key: "op_lost" }) } }, /already on its way \(operation op_lost\)/],
      ["waits for the member's card payment", { status: "WAITING_PAYMENT", startedAt: null, completedAt: null, lastErrorCode: null }, /waiting for the member's card payment \(operation op_lost\)/],
      ["was closed beside a sibling an officer resolved", { status: "CANCELLED" }, /op_lost.*may already be in Xero.*raise by hand only what is missing/],
      ["was closed by a waiver", { status: "SKIPPED" }, /op_lost.*may already be in Xero/],
    ])("MUTATION: another key's stops it whatever became of its row: one that %s (item 4)", async (_which, over, said) => {
      store.operations.push(unanswered(1, over));
      await expect(pass()).rejects.toThrow(said);
      expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: null } });
    });

    it("MUTATION: two rows that each may be in Xero under their own key stop each other, each with a sentence on the failures list, never silently", async () => {
      mine().requestPayload = { ...body, ...myStamp({ firstSentAt: minutesAgo(1).toISOString(), earlierSendUnanswered: true }) };
      store.operations.push(unanswered(1, { status: "PENDING", startedAt: null, completedAt: null, lastErrorCode: null }));
      const first = await pass().catch((error: unknown) => error);
      expect(xeroSyncErrorFields(first)).toEqual({ lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE, lastErrorMessage: expect.stringContaining("already on its way (operation op_lost)") });
      // The first is failed by its caller; then the other is claimed and asks.
      Object.assign(mine(), { status: "FAILED", completedAt: STARTED, lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE });
      const lost = store.operations.find((operation) => operation.id === "op_lost")!;
      Object.assign(lost, { status: "RUNNING", startedAt: STARTED });
      const second = await pass({ claim: { id: "op_lost", startedAt: STARTED }, key: "op_lost" }).catch((error: unknown) => error);
      expect(xeroSyncErrorFields(second)).toEqual({ lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE, lastErrorMessage: expect.stringMatching(/op_mine.*may already be in Xero.*raise by hand only what is missing/) });
    });

    it("MUTATION: the key a send went under is the one on its stamp, whatever the row's key says since (item 3)", async () => {
      // The previous version restated the queued row to a new amount, and so a new key, after the send.
      store.operations.push(unanswered(2, { correlationKey: "restated" }));
      (store.operations[1]!.requestPayload as { createSending: { key: string } }).createSending.key = "op_mine";
      await expect(pass()).resolves.toEqual(again(minutesAgo(2).toISOString()));
      (store.operations[1]!.requestPayload as { createSending: { key: string } }).createSending.key = "k_first";
      store.operations[1]!.correlationKey = "op_mine";
      await expect(pass()).rejects.toThrow(/op_lost.*may already be in Xero/);
    });

    it("MUTATION: the row's own earlier send under ANOTHER key stops it, however recent: Xero would raise both ($90.00 then $120.00, item 3)", async () => {
      mine().requestPayload = { ...body, ...myStamp({ firstSentAt: minutesAgo(1).toISOString(), earlierSendUnanswered: true, key: "k_of_9000_cents" }) };
      await expect(pass()).rejects.toThrow(/op_mine.*may already be in Xero/);
      expect(readCreateSendingStamp(mine().requestPayload)?.sentAt).toBeNull();
    });

    it("MUTATION: a key Xero only ever refused may go again however long ago that was, and the answer says when Xero first heard it (item 6)", async () => {
      mine().requestPayload = { ...body, ...myStamp({ keyFirstUsedAt: EARLIER.toISOString() }) };
      await expect(pass()).resolves.toEqual({ firstUsedAt: EARLIER.toISOString(), unanswered: false });
      // Written before the send: if this run dies now, its send is counted from the key's first use.
      expect(readCreateSendingStamp(mine().requestPayload)).toMatchObject({ sentAt: new Date().toISOString(), firstSentAt: EARLIER.toISOString() });
    });

    it("MUTATION: when Xero first heard the key is read from every row that used it, a refused one included (item 6)", async () => {
      const refusedAt = minutesAgo(3);
      store.operations.push(row("op_refused", { status: "FAILED", correlationKey: "op_mine", startedAt: refusedAt, completedAt: refusedAt, lastErrorCode: "429", responsePayload: { response: { statusCode: 429 } },
        requestPayload: { ...body, ...stamp({ claimStartedAt: refusedAt.toISOString(), sentAt: null, firstSentAt: null, keyFirstUsedAt: refusedAt.toISOString(), key: "op_mine" }) } }));
      await expect(pass()).resolves.toEqual({ firstUsedAt: refusedAt.toISOString(), unanswered: false });
      store.operations.push(unanswered(1, { id: "op_lost_since", correlationKey: "op_mine" }));
      await expect(pass()).resolves.toEqual(again(refusedAt.toISOString()));
      (store.operations[1]!.requestPayload as { createSending: { keyFirstUsedAt: string } }).createSending.keyFirstUsedAt = minutesAgo(5).toISOString();
      await expect(pass()).rejects.toThrow(/op_mine.*may already be in Xero/);
    });

    it("MUTATION: this key's stops it where its row holds no send time, however recent", async () => {
      store.operations.push(unanswered(1, { correlationKey: "op_mine", requestPayload: body }));
      await expect(pass()).rejects.toThrow("may already be in Xero");
    });

    it("MUTATION: the row's own earlier send stops it from 5 minutes on, though no failed row shows it", async () => {
      const own = (minutes: number) => { mine().requestPayload = { ...body, ...myStamp({ firstSentAt: minutesAgo(minutes).toISOString(), earlierSendUnanswered: true }) }; };
      own(5);
      await expect(pass()).rejects.toThrow(/op_mine.*may already be in Xero/);
      own(4.99);
      await expect(pass()).resolves.toEqual(again(minutesAgo(4.99).toISOString()));
    });
  });

  it("MUTATION: a queued row whose send went unanswered repeats its stored body, and stops where there is no body or no time to go by (ALP-1179)", async () => {
    const asked = { billedChangeIds: ["mod_1"], recordPayment: false, key: "op_mine", localModel: "BookingModification" as const };
    const firstSentAt = minutesAgo(1).toISOString();
    mine().requestPayload = { ...body, ...myStamp() };
    await expect(storedSendOfQueuedRow("op_mine", asked)).resolves.toBeNull();
    mine().requestPayload = { ...body, ...myStamp({ firstSentAt }) };
    await expect(storedSendOfQueuedRow("op_mine", asked)).resolves.toMatchObject({ operationId: "op_mine", invoices: body.invoices, firstUsedAt: firstSentAt });
    for (const requestPayload of [myStamp({ firstSentAt }), body, { ...body, ...myStamp({ firstSentAt }), invoicesStoredAsSent: false }]) {
      mine().requestPayload = requestPayload;
      await expect(storedSendOfQueuedRow("op_mine", asked)).rejects.toThrow(/op_mine.*may already be in Xero/);
    }
  });

  it("MUTATION: a refusal of the last send does not answer for an earlier one that never got an answer", async () => {
    store.operations.push(row("op_slow", { status: "FAILED", startedAt: EARLIER, completedAt: STARTED, lastErrorCode: "400", responsePayload: { response: { statusCode: 400 } }, requestPayload: stamp({ earlierSendUnanswered: true }) }));
    await expect(pass()).rejects.toThrow("may already be in Xero");
  });

  it("MUTATION: an officer sent to raise it by hand is told of the card payment only where one would be recorded", async () => {
    store.operations.push(row("op_slow", { status: "FAILED", completedAt: STARTED, lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, requestPayload: stamp() }));
    await expect(pass({ recordPayment: true })).rejects.toThrow("already paid this charge by card");
    await expect(pass()).rejects.not.toThrow("already paid this charge by card");
  });

  /** A queued row that went back on the queue, or was queued, beside the row an officer marked: no Retry's plan stands between them. */
  describe("an officer's mark on another attempt (ALP-1179)", () => {
    const failed = (id: string, over: Record<string, unknown>) =>
      row(id, { status: "FAILED", createdAt: EARLIER, startedAt: EARLIER, completedAt: EARLIER, lastErrorCode: "400", responsePayload: { response: { statusCode: 400 } }, replayable: true, ...over });
    beforeEach(() => {
      Object.assign(mine(), { createdAt: EARLIER, replayable: true });
    });

    it.each([
      ["its own key's, marked non-replayable", { correlationKey: "op_mine", replayable: false }, "marked non-replayable"],
      ["one that never said its key, marked non-replayable", { correlationKey: null, replayable: false }, "marked non-replayable"],
      ["another request's, marked as made by hand since this one was queued", { manuallyResolvedAt: STARTED }, "made by hand in Xero (operation op_marked)"],
      ["another change's on the same invoice, marked as made by hand", { localId: "mod_2", manuallyResolvedAt: STARTED }, "made by hand in Xero (operation op_marked)"],
    ])("MUTATION: %s stops it, and nothing is stamped as sent", async (_which, over, said) => {
      store.operations.push(failed("op_marked", over));
      await expect(pass({ billedChangeIds: ["mod_1", "mod_2"] })).rejects.toThrow(said);
      expect(readCreateSendingStamp(mine().requestPayload)?.sentAt).toBeNull();
    });

    it.each([
      ["another request's, only marked non-replayable", { replayable: false }],
      ["its own key's on another change, marked non-replayable", { localId: "mod_2", correlationKey: "op_mine", replayable: false }],
      ["another request's, marked as made by hand before this one was queued", { manuallyResolvedAt: new Date(EARLIER.getTime() - 1) }],
      ["its own key's, with no mark", { correlationKey: "op_mine" }],
    ])("%s stops nothing", async (_which, over) => {
      store.operations.push(failed("op_marked", over));
      await expect(pass({ billedChangeIds: ["mod_1", "mod_2"] })).resolves.toMatchObject({ unanswered: false });
    });

    it("MUTATION: a retry's own row is held to when the request it replays was queued, never to when the retry began", async () => {
      Object.assign(mine(), { createdAt: STARTED, requestPayload: { ...body, ...myStamp(), supplementaryRetry: { sourceId: "op_queued", cents: 9000, billedChangeIds: ["mod_1"] } } });
      store.operations.push(failed("op_queued", { correlationKey: "op_mine" }), failed("op_marked", { manuallyResolvedAt: new Date(EARLIER.getTime() + 1) }));
      await expect(pass()).rejects.toThrow("made by hand in Xero (operation op_marked)");
    });

    it("MUTATION: where a send under its key went unanswered, a mark is told as that: its invoice may be there", async () => {
      const at = minutesAgo(1).toISOString();
      store.operations.push(failed("op_lost", { correlationKey: "op_mine", lastErrorCode: "TIMEOUT", responsePayload: null, replayable: false, requestPayload: { ...body, ...stamp({ claimStartedAt: EARLIER.toISOString(), sentAt: at, firstSentAt: at, key: "op_mine" }) } }));
      await expect(pass()).rejects.toThrow(/may already be in Xero/);
    });
  });

  it("MUTATION: a second ask is held to its own review share, never to its change's own invoice", async () => {
    store.links = [{ localModel: "BookingModification", localId: "mod_1", xeroObjectType: "INVOICE", role: "SUPPLEMENTARY_INVOICE", active: true, xeroObjectId: "inv_1", metadata: null }];
    mine().localModel = "ManualRefundTask";
    mine().localId = "task_1";
    await expect(pass({ localModel: "ManualRefundTask", billedChangeIds: ["task_1"] })).resolves.toEqual(GO);
    expect(store.locked).toEqual(["task_1"]);
    store.links[0]!.localModel = "ManualRefundTask";
    store.links[0]!.localId = "task_1";
    await expect(pass({ localModel: "ManualRefundTask", billedChangeIds: ["task_1"] })).rejects.toThrow("already in Xero");
  });
});

/** What a combined invoice leaves for the change asked about, once the other changes on it are taken off. */
describe("readSupplementaryInvoiceAttempts covers (ALP-1125)", () => {
  it.each([
    ["$115 for a $70 change and a $45 one covers the $70", 11_500, 4_500, true],
    ["$114 does not", 11_400, 4_500, false],
    ["$20 for a $70 change and a $50 reduction does not cover the $70", 2_000, -5_000, false],
    ["$70 beside a $50 reduction does", 7_000, -5_000, true],
  ])("MUTATION: %s", async (_which, cents, otherCents, covered) => {
    const combined = row("op_combined", { status: "PENDING", requestPayload: stamp({ cents, billedChangeIds: ["mod_1", "mod_2"] }) });
    const db = {
      bookingModification: { findMany: async () => [{ id: "mod_1", priceDiffCents: 7_000, changeFeeCents: 0 }, { id: "mod_2", priceDiffCents: otherCents, changeFeeCents: 0 }] },
      xeroSyncOperation: { findMany: async () => [combined] },
      xeroObjectLink: { findMany: async () => [] },
    } as unknown as Prisma.TransactionClient;
    const attempts = await readSupplementaryInvoiceAttempts(db, { localModel: "BookingModification", changeIds: ["mod_1"] });
    expect(attempts.covers(attempts.rows[0]!, { localId: "mod_1", changeIds: ["mod_1"], cents: 7_000 })).toBe(covered);
  });
});

describe("readSupplementaryInvoiceAttempts standsInXero (ALP-1154)", () => {
  const VOIDED = { status: "VOIDED" };
  it.each([
    ["finished, and its link stands", { status: "SUCCEEDED" }, [{ xeroObjectId: "inv_1" }], true],
    ["raised with its payment still to record", { status: "PARTIAL" }, [{ xeroObjectId: "inv_1" }], true],
    ["voided there, though its link stays active", { status: "SUCCEEDED" }, [{ xeroObjectId: "inv_1", metadata: VOIDED }], false],
    ["voided there, beside another invoice that stands", { status: "SUCCEEDED" }, [{ xeroObjectId: "inv_1", metadata: VOIDED }, { xeroObjectId: "inv_2" }], false],
    ["the same invoice id on another change", { status: "SUCCEEDED" }, [{ xeroObjectId: "inv_1", localId: "mod_2" }], false],
    ["failed", { status: "FAILED" }, [{ xeroObjectId: "inv_1" }], false],
  ] as Array<[string, Partial<XeroSyncOperation>, Array<Record<string, unknown>>, boolean]>)("MUTATION: %s", async (_which, over, links, stands) => {
    const mineRow = row("op_1", { xeroObjectId: "inv_1", requestPayload: stamp({ billedChangeIds: ["mod_1", "mod_2"] }), ...over });
    const db = {
      bookingModification: { findMany: async () => [{ id: "mod_1", priceDiffCents: 9_000, changeFeeCents: 0 }, { id: "mod_2", priceDiffCents: 0, changeFeeCents: 0 }] },
      xeroSyncOperation: { findMany: async () => [mineRow] },
      xeroObjectLink: { findMany: async () => links.map((link) => ({ localId: "mod_1", metadata: null, ...link })) },
    } as unknown as Prisma.TransactionClient;
    const attempts = await readSupplementaryInvoiceAttempts(db, { localModel: "BookingModification", changeIds: ["mod_1", "mod_2"] });
    expect(attempts.standsInXero(attempts.rows[0]!)).toBe(stands);
  });
});

/** What becomes of the stamp where the send the gate let through is answered with a refusal. */
describe("sendThroughSupplementaryInvoiceGate, refused (ALP-1125)", () => {
  const refusal = Object.assign(new Error("Account code 200 has been archived"), { response: { statusCode: 400, body: {} } });
  let unsent: ReturnType<typeof unsentStamp>;
  /** Sends `op_mine`; `meanwhile` is what another writer does while Xero is asked. */
  const send = (meanwhile: () => void, error: Error = refusal) =>
    sendThroughSupplementaryInvoiceGate(
      { claim, key: "k", bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null },
      { create: async () => { meanwhile(); throw error; }, unsent },
    );
  beforeEach(() => {
    unsent = unsentStamp(null, { claim, key: "k", cents: 9000, billedChangeIds: ["mod_1"] });
    store.operations = [row("op_mine", { requestPayload: { ...body, recordPayment: true, createSending: { ...unsent } } })];
    store.links = [];
    store.locked = [];
    store.whileWaiting = null;
  });

  it("MUTATION: one that comes back after the stale reset still says the invoice was not sent, and keeps what the row was told since", async () => {
    await expect(send(() => {
      Object.assign(mine(), { status: "FAILED", lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, requestPayload: { ...(mine().requestPayload as object), recordPayment: false } });
    })).rejects.toBe(refusal);
    expect(mine().requestPayload).toEqual({ ...body, recordPayment: false, createSending: unsent });
    expect(store.locked).toEqual(["mod_1", "mod_1"]);
  });

  it.each([
    ["claimed again by another run", { startedAt: new Date(STARTED.getTime() + 1) }],
    ["queued again", { status: "PENDING" }],
    ["finished", { status: "SUCCEEDED" }],
  ])("MUTATION: it writes nothing on a row %s", async (_which, over) => {
    await expect(send(() => { Object.assign(mine(), over); })).rejects.toBe(refusal);
    expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: expect.any(String) } });
  });

  it("MUTATION: no answer at all leaves the send on the row", async () => {
    await expect(send(() => undefined, new Error("socket hang up"))).rejects.toThrow("socket hang up");
    expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: expect.any(String) } });
  });

  it("MUTATION: a try left unanswered is written on the row, so a refused contact repair after it is not read as Xero's answer (ALP-1154)", async () => {
    await expect(send(() => undefined, Object.assign(new Error("Contact archived"), { response: { statusCode: 400, body: {} }, earlierTryUnanswered: true }))).rejects.toThrow("Contact archived");
    Object.assign(mine(), { status: "FAILED", responsePayload: { response: { statusCode: 429 } } });
    const failed = mine() as unknown as XeroSyncOperation;
    expect(unansweredSend(failed, [failed])).not.toBe("none");
  });

  it("MUTATION: what an earlier send left unanswered is counted at every try of this one (ALP-1154)", async () => {
    vi.useFakeTimers({ now: STARTED });
    const firstSentAt = minutesAgo(4).toISOString();
    unsent = { ...unsent, firstSentAt, earlierSendUnanswered: true };
    mine().requestPayload = { ...body, createSending: { ...unsent } };
    const tries = vi.fn().mockRejectedValue(refusal);
    const sent = sendThroughSupplementaryInvoiceGate(
      { claim, key: "k", bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null },
      { unsent, create: async (eachTry) => {
        await eachTry(tries).catch(() => undefined);
        vi.setSystemTime(STARTED.getTime() + 60_000);
        return eachTry(tries);
      } },
    );
    await expect(sent).rejects.toThrow(MAY_BE_IN_XERO_REASON("op_mine"));
    expect(tries).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  /** One create of several tries, minutes apart, on a row that stopped being this run's meanwhile. */
  describe("a try asks again whether the run still owns its row (ALP-1179)", () => {
    const ended = () => Object.assign(mine(), { status: "FAILED", lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE });
    const tries = (...answers: Array<{ throws?: unknown; then?: () => unknown }>) => {
      const attempt = vi.fn(async () => {
        const answer = answers.shift() ?? {};
        answer.then?.();
        if (answer.throws) throw answer.throws;
        return "raised";
      });
      const sent = sendThroughSupplementaryInvoiceGate(
        { claim, key: "k", bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null },
        { unsent, create: async (eachTry) => eachTry(attempt).catch((error: unknown) => {
          // As `callXeroApi`: a stop is no answer of Xero's, so it is never tried again.
          if (error instanceof SupplementaryInvoiceSendStoppedError) throw error;
          return eachTry(attempt);
        }) },
      );
      return { attempt, sent };
    };

    it("MUTATION: ended after the gate and before the first try: nothing is sent, and the row says so", async () => {
      store.afterWork = ended;
      const { attempt, sent } = tries();
      await expect(sent).rejects.toThrow(CLAIM_ENDED_REASON);
      expect(attempt).not.toHaveBeenCalled();
      expect(readCreateSendingStamp(mine().requestPayload)).toEqual(unsent);
      expect(unsent).toMatchObject({ sentAt: null, firstSentAt: null, earlierSendUnanswered: false });
    });

    it("MUTATION: ended while a refused try waits to go again: the second is not sent, and the row still says nothing went", async () => {
      const { attempt, sent } = tries({ throws: refusal, then: ended });
      await expect(sent).rejects.toThrow(CLAIM_ENDED_REASON);
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(readCreateSendingStamp(mine().requestPayload)).toMatchObject({ sentAt: null, firstSentAt: null, keyFirstUsedAt: expect.any(String) });
    });

    it("MUTATION: ended after a try Xero never answered: the row still says that one may be there", async () => {
      const { attempt, sent } = tries({ throws: new Error("socket hang up"), then: ended });
      await expect(sent).rejects.toThrow(CLAIM_ENDED_REASON);
      expect(attempt).toHaveBeenCalledTimes(1);
      expect(readCreateSendingStamp(mine().requestPayload)).toMatchObject({ sentAt: expect.any(String), firstSentAt: expect.any(String), earlierSendUnanswered: true });
    });

    it("MUTATION: a row that cannot be read lets nothing go", async () => {
      store.afterWork = () => { store.unreadable = true; };
      const { attempt, sent } = tries();
      await expect(sent).rejects.toThrow(GATE_NOT_PASSED_REASON);
      expect(attempt).not.toHaveBeenCalled();
    });

    it("a run that still owns its row goes on", async () => {
      const { attempt, sent } = tries({ throws: refusal });
      await expect(sent).resolves.toBe("raised");
      expect(attempt).toHaveBeenCalledTimes(2);
    });
  });

  describe("when Xero first heard the key (ALP-1154, item 6)", () => {
    const neverOpened = '{"response":{"statusCode":0,"body":"connect ECONNREFUSED 127.0.0.1:443"}}';
    const through = (error: unknown) =>
      sendThroughSupplementaryInvoiceGate(
        { claim, key: "k", bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null },
        { unsent, create: (eachTry) => eachTry(async () => { throw error; }) },
      ).catch(() => readCreateSendingStamp(mine().requestPayload)!);
    beforeEach(() => { vi.useFakeTimers({ now: STARTED }); });
    afterEach(() => { vi.useRealTimers(); });

    it("MUTATION: a refusal used the key, so its time is written on the row, which still says nothing was sent", async () => {
      expect(await through(refusal)).toMatchObject({ sentAt: null, firstSentAt: null, earlierSendUnanswered: false, keyFirstUsedAt: STARTED.toISOString() });
    });

    it.each([
      ["first heard inside the call", null, 2.5, 2],
      ["first heard on an earlier claim, 4 minutes ago", minutesAgo(4).toISOString(), 1, 1],
    ])("MUTATION: a key only refused, and still known as the call began, is not repeated past its time (%s): it ends at once on Xero's last refusal, and the row still says nothing was sent", async (_when, keyFirstUsedAt, tryMinutes, calls) => {
      const { resetXeroRateLimitStateForTests, withXeroRetry } = await import("@/lib/xero-api-client");
      resetXeroRateLimitStateForTests();
      const refusals = [1, 2].map((n) => Object.assign(new Error(`Refused ${n}`), { response: { statusCode: 429, headers: { "retry-after": "1" }, body: {} } }));
      if (keyFirstUsedAt) mine().requestPayload = { ...body, ...myStamp({ key: "k", keyFirstUsedAt }) };
      const answers = [...refusals];
      const onRateLimit = vi.fn();
      const running = sendThroughSupplementaryInvoiceGate(
        { claim, key: "k", bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null },
        { unsent, create: (eachTry) => withXeroRetry(() => eachTry(async () => {
          await new Promise((resolve) => { setTimeout(resolve, tryMinutes * 60_000); });
          const refused = answers.shift();
          if (refused) throw refused;
          return "raised";
        }), { onRateLimit }) },
      ).catch((error: unknown) => error);
      await vi.runAllTimersAsync();
      expect(await running).toBe(refusals[calls - 1]);
      expect(answers).toHaveLength(2 - calls);
      // Only what Xero itself refused is counted and waited on.
      expect(onRateLimit).toHaveBeenCalledTimes(calls);
      expect(readCreateSendingStamp(mine().requestPayload)).toMatchObject({ sentAt: null, firstSentAt: null, earlierSendUnanswered: false, keyFirstUsedAt: keyFirstUsedAt ?? STARTED.toISOString() });
    });

    it("MUTATION: a connection that never opened used no key and sent nothing (item 9)", async () => {
      expect(await through(neverOpened)).toMatchObject({ sentAt: null, firstSentAt: null, earlierSendUnanswered: false, keyFirstUsedAt: null });
    });

    it("MUTATION: a send left unanswered after an earlier refusal counts from the refusal, never from itself", async () => {
      const refusedAt = minutesAgo(4).toISOString();
      unsent = { ...unsent, keyFirstUsedAt: refusedAt };
      mine().requestPayload = { ...body, createSending: { ...unsent } };
      expect(await through(new Error("socket hang up"))).toMatchObject({ sentAt: STARTED.toISOString(), firstSentAt: refusedAt, earlierSendUnanswered: true, keyFirstUsedAt: refusedAt });
    });
  });

  it("MUTATION: what the row says before a send keeps the key an unanswered send went under, and the first use of this key only (ALP-1154)", () => {
    const create = { claim, key: "k", cents: 12_000, billedChangeIds: ["mod_1"] };
    const at = EARLIER.toISOString();
    expect(unsentStamp(stamp({ sentAt: null, firstSentAt: null, keyFirstUsedAt: at }), create)).toMatchObject({ key: "k", firstSentAt: null, keyFirstUsedAt: at });
    expect(unsentStamp(stamp({ sentAt: null, firstSentAt: null, keyFirstUsedAt: at, key: "k_before" }), create)).toMatchObject({ key: "k", firstSentAt: null, keyFirstUsedAt: null });
    expect(unsentStamp(stamp({ key: "k_before" }), create)).toMatchObject({ key: "k_before", firstSentAt: at, earlierSendUnanswered: true, keyFirstUsedAt: null });
  });

  it("MUTATION: Xero's answer is reported even where the row cannot be written", async () => {
    await expect(send(() => { store.whileWaiting = () => { throw new Error("database away"); }; })).rejects.toBe(refusal);
  });
});

/** ALP-1154: one create can be tried several times, minutes apart, inside `callXeroApi`. */
describe("onlyWhileXeroKnowsKey, under the real retries (ALP-1154)", () => {
  const TOO_OLD = new Error("Xero may have forgotten this key");
  const reply = (statusCode: number, headers: Record<string, string> = {}) => Object.assign(new Error(`Xero answered ${statusCode}`), { response: { statusCode, headers, body: {} } });
  beforeEach(() => { vi.useFakeTimers({ now: STARTED }); });
  afterEach(() => { vi.useRealTimers(); });

  /** Runs `answers` one a try, each `tryMinutes` long, and says how many reached Xero and how it ended. */
  async function tried(clock: KeyClock, tryMinutes: number, answers: Array<Error | "raised">) {
    const { withXeroRetry } = await import("@/lib/xero-api-client");
    const eachTry = onlyWhileXeroKnowsKey({ ...clock }, () => TOO_OLD);
    let calls = 0;
    const running = withXeroRetry(() => eachTry(async () => {
      const answer = answers[calls++]!;
      await new Promise((resolve) => { setTimeout(resolve, tryMinutes * 60_000); });
      if (answer instanceof Error) throw answer;
      return answer;
    }), { context: "createInvoices" }).catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    return { ended: await running, calls };
  }

  it("MUTATION: a create with a try Xero never answered never ends on a later refusal, even where its key's time runs out between the two checks", async () => {
    // Every reading of the clock is a moment later, so the 5 minutes end between them.
    for (const startAt of [0, 1, 2, 3]) {
      let now = STARTED.getTime();
      const clock: KeyClock = { firstUsedAt: STARTED.toISOString(), unanswered: false };
      const spy = vi.spyOn(Date, "now").mockImplementation(() => now++);
      const eachTry = onlyWhileXeroKnowsKey(clock, () => TOO_OLD);
      await expect(eachTry(() => Promise.reject(reply(503)))).rejects.toThrow("Xero answered 503");
      await expect(eachTry(() => Promise.reject(reply(429)))).rejects.toThrow("Xero answered 429");
      now = STARTED.getTime() + 5 * 60_000 - startAt;
      const ended = await eachTry(() => Promise.resolve("raised")).catch((error: unknown) => error);
      spy.mockRestore();
      expect(["raised", TOO_OLD]).toContain(ended);
    }
  });

  it("MUTATION: a create ended on a refusal names Xero's answer in the usage record, and reads as no rate limit of its own", async () => {
    const { getXeroErrorStatusCode } = await import("@/lib/xero-error-shape");
    const eachTry = onlyWhileXeroKnowsKey({ firstUsedAt: STARTED.toISOString(), unanswered: false }, () => TOO_OLD);
    await expect(eachTry(() => Promise.reject(reply(429)))).rejects.toThrow("Xero answered 429");
    vi.setSystemTime(STARTED.getTime() + 5 * 60_000);
    const ended = await eachTry(() => Promise.resolve("raised")).catch((error: unknown) => error);
    expect((ended as Error).message).toContain("HTTP 429");
    expect(getXeroErrorStatusCode(ended)).toBeUndefined();
  });

  it("MUTATION: a 5xx leaves the key's clock running from the start of that try: past 5 minutes nothing more is sent", async () => {
    expect(await tried(GO, 5, [reply(503), "raised"])).toEqual({ ended: TOO_OLD, calls: 1 });
    expect(await tried(GO, 1, [reply(503), "raised"])).toEqual({ ended: "raised", calls: 2 });
  });

  it("MUTATION: 429s alone raised nothing, so while Xero knows the key they never stop it", async () => {
    expect(await tried(GO, 1, [reply(429, { "retry-after": "60" }), reply(429, { "retry-after": "60" }), "raised"])).toEqual({ ended: "raised", calls: 3 });
  });

  it("MUTATION: a 429 after an unanswered try does not put its clock back", async () => {
    expect(await tried(GO, 2.5, [reply(503), reply(429, { "retry-after": "1" }), "raised"])).toEqual({ ended: TOO_OLD, calls: 2 });
  });

  it("MUTATION: a refused try used the key: a later try left unanswered counts from it (429 at 0:00, then one lost; item 6)", async () => {
    const { resetXeroRateLimitStateForTests } = await import("@/lib/xero-api-client");
    const clock = { ...GO };
    const eachTry = onlyWhileXeroKnowsKey(clock, () => TOO_OLD);
    await expect(eachTry(async () => { throw reply(429); })).rejects.toThrow("429");
    expect(clock).toMatchObject({ firstUsedAt: STARTED.toISOString(), unanswered: false });
    vi.setSystemTime(STARTED.getTime() + 100_000);
    await expect(eachTry(async () => { throw reply(503); })).rejects.toThrow("503");
    expect(clock).toMatchObject(again(STARTED.toISOString()));
    // 4:59 after the 429 the same request may still go; at 5:00 it may not, though the lost try began only 3:20 before.
    vi.setSystemTime(STARTED.getTime() + 299_000);
    await expect(eachTry(async () => "raised")).resolves.toBe("raised");
    vi.setSystemTime(STARTED.getTime() + 300_000);
    await expect(eachTry(async () => "raised")).rejects.toBe(TOO_OLD);
    vi.setSystemTime(STARTED);
    // The same from an earlier claim's refusal, and a key only ever refused still goes.
    resetXeroRateLimitStateForTests();
    expect(await tried({ firstUsedAt: minutesAgo(4).toISOString(), unanswered: false }, 1, [reply(503), "raised"])).toEqual({ ended: TOO_OLD, calls: 1 });
    expect(await tried({ firstUsedAt: EARLIER.toISOString(), unanswered: false }, 1, [reply(429, { "retry-after": "1" }), "raised"])).toEqual({ ended: "raised", calls: 2 });
  });

  it("MUTATION: a try that never got a connection used no key and starts no clock (item 9)", async () => {
    const neverOpened = '{"response":{"statusCode":0,"body":"getaddrinfo ENOTFOUND api.xero.com"}}';
    const clock = { ...GO };
    await expect(onlyWhileXeroKnowsKey(clock, () => TOO_OLD)(async () => { throw neverOpened; })).rejects.toBe(neverOpened);
    expect(clock).toEqual(GO);
    await expect(onlyWhileXeroKnowsKey(clock, () => TOO_OLD)(async () => { throw new Error("socket hang up"); })).rejects.toThrow("socket hang up");
    expect(clock).toMatchObject({ firstUsedAt: STARTED.toISOString(), unanswered: true });
  });

  it("MUTATION: an earlier send's own time counts from the first try", async () => {
    expect(await tried(again(minutesAgo(4).toISOString()), 1, [reply(429, { "retry-after": "1" }), "raised"])).toEqual({ ended: TOO_OLD, calls: 1 });
    expect(await tried(again(minutesAgo(5).toISOString()), 1, ["raised"])).toEqual({ ended: TOO_OLD, calls: 0 });
  });
});
