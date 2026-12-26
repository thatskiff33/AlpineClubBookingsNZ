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
}));

vi.mock("@/lib/prisma", () => {
  const match = (rows: Record<string, unknown>[], where: Record<string, unknown>) => rows.filter((row) => matchesWhere(row, where));
  const prisma = {
    $transaction: async (run: (tx: unknown) => unknown) => {
      const answer = await run(prisma);
      if (store.atCommit) throw store.atCommit;
      return answer;
    },
    $executeRaw: async (_sql: unknown, _namespace: string, key: string) => {
      store.locked.push(key);
      store.whileWaiting?.();
      store.whileWaiting = null;
    },
    bookingModification: { findMany: async () => ["mod_1", "mod_2"].map((id) => ({ id, priceDiffCents: 4500, changeFeeCents: 0 })) },
    xeroObjectLink: { findMany: async ({ where }: { where: Record<string, unknown> }) => match(store.links, where) },
    xeroSyncOperation: {
      findMany: async ({ where }: { where: Record<string, unknown> }) => match(store.operations, where),
      findFirst: async ({ where }: { where: Record<string, unknown> }) => match(store.operations, where)[0] ?? null,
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
import { GATE_NOT_PASSED_REASON, MAY_BE_IN_XERO_REASON } from "@/lib/xero-supplementary-invoice-refusals";
import { onlyWhileXeroKnowsKey, passSupplementaryInvoiceSendGate, sendThroughSupplementaryInvoiceGate, SupplementaryInvoiceSendStoppedError, unsentStamp } from "@/lib/xero-supplementary-invoice-send-gate";
import { xeroSyncErrorFields } from "@/lib/xero-sync-error-text";

const STARTED = new Date("2026-07-01T00:00:00.000Z");
const EARLIER = new Date("2026-06-30T00:00:00.000Z");
const claim = { id: "op_mine", startedAt: STARTED };
const stamp = (over: Record<string, unknown> = {}) => ({
  createSending: { claimStartedAt: EARLIER.toISOString(), sentAt: EARLIER.toISOString(), firstSentAt: EARLIER.toISOString(), earlierSendUnanswered: false, key: "k", cents: 9000, billedChangeIds: ["mod_1"], ...over },
});
const body = { invoices: [{ total: 90 }] };

function row(id: string, over: Record<string, unknown> = {}): Row {
  return {
    id, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", localModel: "BookingModification", localId: "mod_1", queueType: null,
    status: "RUNNING", correlationKey: id, startedAt: STARTED, completedAt: null, manuallyResolvedAt: null, requestPayload: null, responsePayload: null, lastErrorCode: null, xeroObjectId: null, ...over,
  };
}
/** What the gate answers where Xero never heard this key before. */
const GO = { keyFirstSentAt: null };
const minutesAgo = (minutes: number) => new Date(STARTED.getTime() - minutes * 60_000);
const mine = () => store.operations.find((operation) => operation.id === "op_mine")!;
const pass = (over: Partial<Parameters<typeof passSupplementaryInvoiceSendGate>[0]> = {}) =>
  passSupplementaryInvoiceSendGate({ claim, bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null, ...over });

/** ALP-1125 (`INV-PAY-183`): the last question before a supplementary invoice goes to Xero. */
describe("passSupplementaryInvoiceSendGate (ALP-1125)", () => {
  beforeEach(() => {
    store.operations = [row("op_mine", { requestPayload: { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt: null }) } })];
    store.links = [];
    store.locked = [];
    store.whileWaiting = null;
    store.atCommit = null;
  });

  it("MUTATION: a wait for the keys that timed out is a stop in plain words, and says nothing was sent", async () => {
    store.whileWaiting = () => {
      throw new Error("Transaction API error: Unable to start a transaction in the given time.");
    };
    const stopped = await pass().catch((error: unknown) => error);
    expect(stopped).toBeInstanceOf(SupplementaryInvoiceSendStoppedError);
    const recorded = xeroSyncErrorFields(stopped);
    expect(recorded).toEqual({ lastErrorCode: XERO_SUPPLEMENTARY_INVOICE_STOPPED_CODE, lastErrorMessage: GATE_NOT_PASSED_REASON });
    expect(recorded.lastErrorMessage).toContain("nothing was sent");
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
    expect(mine().requestPayload).toEqual({ ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt, firstSentAt: sentAt }) });
  });

  it("MUTATION: keeps when the row first went out unanswered", async () => {
    const firstSentAt = minutesAgo(4).toISOString();
    mine().requestPayload = stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt, earlierSendUnanswered: true });
    await expect(pass()).resolves.toEqual({ keyFirstSentAt: firstSentAt });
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
      row("op_before_its_gate", { requestPayload: { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null }) } }),
      row("op_queued", { status: "PENDING", startedAt: null }),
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
      return row("op_lost", { status: "FAILED", startedAt: sent, completedAt: sent, lastErrorCode: "TIMEOUT", requestPayload: { ...body, ...stamp({ claimStartedAt: at, sentAt: at, firstSentAt: at }) }, ...over });
    };

    it("MUTATION: another key's stops it however short a time ago it went", async () => {
      store.operations.push(unanswered(0));
      await expect(pass()).rejects.toThrow(/op_lost.*may already be in Xero/);
      expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: null } });
    });

    it("MUTATION: this key's may go again for 5 minutes, and the sender is told since when Xero has known it", async () => {
      store.operations.push(unanswered(4.99, { correlationKey: "op_mine" }), unanswered(2, { id: "op_lost_again", correlationKey: "op_mine" }));
      await expect(pass()).resolves.toEqual({ keyFirstSentAt: minutesAgo(4.99).toISOString() });
    });

    it("MUTATION: this key's stops it from 5 minutes on, with the way out", async () => {
      store.operations.push(unanswered(5, { correlationKey: "op_mine" }));
      await expect(pass()).rejects.toThrow(/op_lost.*Check Xero for that one\. Raise by hand only what is missing there\. Once the full amount is billed, mark every failed operation for this booking change resolved\./);
    });

    it("MUTATION: this key's stops it where its row holds no send time, however recent", async () => {
      store.operations.push(unanswered(1, { correlationKey: "op_mine", requestPayload: body }));
      await expect(pass()).rejects.toThrow("may already be in Xero");
    });

    it("MUTATION: the row's own earlier send stops it from 5 minutes on, though no failed row shows it", async () => {
      const own = (minutes: number) => { mine().requestPayload = { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt: minutesAgo(minutes).toISOString(), earlierSendUnanswered: true }) }; };
      own(5);
      await expect(pass()).rejects.toThrow(/op_mine.*may already be in Xero/);
      own(4.99);
      await expect(pass()).resolves.toEqual({ keyFirstSentAt: minutesAgo(4.99).toISOString() });
    });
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
      { claim, bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null },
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
      { claim, bookingId: "booking_1", localModel: "BookingModification", billedChangeIds: ["mod_1"], recordPayment: false, organiserExtraChangeId: null },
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
  async function tried(keyFirstSentAt: string | null, tryMinutes: number, answers: Array<Error | "raised">) {
    const { withXeroRetry } = await import("@/lib/xero-api-client");
    const eachTry = onlyWhileXeroKnowsKey(keyFirstSentAt, () => TOO_OLD);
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

  it("MUTATION: a 5xx leaves the key's clock running from the start of that try: past 5 minutes nothing more is sent", async () => {
    expect(await tried(null, 5, [reply(503), "raised"])).toEqual({ ended: TOO_OLD, calls: 1 });
    expect(await tried(null, 1, [reply(503), "raised"])).toEqual({ ended: "raised", calls: 2 });
  });

  it("MUTATION: 429s alone raised nothing, so they never stop it", async () => {
    expect(await tried(null, 5, [reply(429, { "retry-after": "60" }), reply(429, { "retry-after": "60" }), "raised"])).toEqual({ ended: "raised", calls: 3 });
  });

  it("MUTATION: a 429 after an unanswered try does not put its clock back", async () => {
    expect(await tried(null, 2.5, [reply(503), reply(429, { "retry-after": "1" }), "raised"])).toEqual({ ended: TOO_OLD, calls: 2 });
  });

  it("MUTATION: an earlier send's own time counts from the first try", async () => {
    expect(await tried(minutesAgo(4).toISOString(), 1, [reply(429, { "retry-after": "1" }), "raised"])).toEqual({ ended: TOO_OLD, calls: 1 });
    expect(await tried(minutesAgo(5).toISOString(), 1, ["raised"])).toEqual({ ended: TOO_OLD, calls: 0 });
  });
});
