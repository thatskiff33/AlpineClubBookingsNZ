import type { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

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
import { readCreateSendingStamp, readSupplementaryInvoiceAttempts } from "@/lib/xero-supplementary-invoice-attempts";
import { GATE_NOT_PASSED_REASON } from "@/lib/xero-supplementary-invoice-refusals";
import { passSupplementaryInvoiceSendGate, sendThroughSupplementaryInvoiceGate, SupplementaryInvoiceSendStoppedError, unsentStamp } from "@/lib/xero-supplementary-invoice-send-gate";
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
    await expect(pass({ billedChangeIds: ["mod_2", "mod_1", "mod_2"] })).resolves.toBe("send");
    expect(store.locked).toEqual(["mod_1", "mod_2"]);
    const sentAt = new Date().toISOString();
    expect(mine().requestPayload).toEqual({ ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt, firstSentAt: sentAt }) });
  });

  it("MUTATION: keeps when the row first went out unanswered", async () => {
    mine().requestPayload = stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, earlierSendUnanswered: true });
    await pass();
    expect(mine().requestPayload).toMatchObject({ createSending: { sentAt: new Date().toISOString(), firstSentAt: EARLIER.toISOString(), earlierSendUnanswered: true } });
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
    await expect(pass()).resolves.toBe("send");
  });

  it("MUTATION: an invoice that landed while the keys were waited for stops it, and one voided in Xero does not", async () => {
    const link = (metadata: unknown) => ({ localModel: "BookingModification", localId: "mod_1", xeroObjectType: "INVOICE", role: "SUPPLEMENTARY_INVOICE", active: true, xeroObjectId: "inv_1", metadata });
    store.whileWaiting = () => { store.links = [link(null)]; };
    await expect(pass()).rejects.toThrow("already in Xero");
    await expect(pass({ billedChangeIds: ["mod_1", "mod_2"] })).rejects.toThrow("may cover only part of it");
    await expect(pass()).rejects.not.toThrow("may cover only part of it");
    store.links = [link({ status: "VOIDED" })];
    await expect(pass()).resolves.toBe("send");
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
    ["failed inside Xero's own six minutes (ALP-1154)", { startedAt: EARLIER, completedAt: new Date(EARLIER.getTime() + 5 * 60_000), lastErrorCode: "TIMEOUT" }, false],
    ["was refused by Xero, however long it ran", { startedAt: EARLIER, completedAt: STARTED, lastErrorCode: "400", responsePayload: { response: { statusCode: 400 } } }, false],
  ])("MUTATION: another attempt that %s", async (_which, over, stops) => {
    for (const requestPayload of [{ ...body, ...stamp() }, body]) {
      store.operations = [row("op_mine", { requestPayload: body }), row("op_slow", { status: "FAILED", requestPayload, ...over })];
      if (stops) await expect(pass()).rejects.toThrow(/may already be in Xero.*op_slow|op_slow.*may already be in Xero/);
      else await expect(pass()).resolves.toBe("send");
    }
  });

  it.each([
    ["its own claim says it was kept back", { ...body, ...stamp({ claimStartedAt: STARTED.toISOString(), sentAt: null, firstSentAt: null }) }, false],
    ["an earlier claim was kept back, and this one was lost before it stored a body", stamp({ sentAt: null, firstSentAt: null }), false],
    ["an earlier claim was kept back, and the previous version then ran it with its body stored", { ...body, ...stamp({ sentAt: null, firstSentAt: null }) }, true],
  ])("MUTATION: a row reset as stale may be in Xero only where a send of it can have gone out: %s", async (_which, requestPayload, stops) => {
    store.operations.push(row("op_reset", { status: "FAILED", completedAt: STARTED, lastErrorCode: XERO_ORPHANED_STALE_RUNNING_ERROR_CODE, requestPayload }));
    if (stops) await expect(pass()).rejects.toThrow(/may already be in Xero.*op_reset|op_reset.*may already be in Xero/);
    else await expect(pass()).resolves.toBe("send");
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
    await expect(pass({ localModel: "ManualRefundTask", billedChangeIds: ["task_1"] })).resolves.toBe("send");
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

  it("MUTATION: Xero's answer is reported even where the row cannot be written", async () => {
    await expect(send(() => { store.whileWaiting = () => { throw new Error("database away"); }; })).rejects.toBe(refusal);
  });
});
