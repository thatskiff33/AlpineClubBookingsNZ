import { Prisma } from "@prisma/client";
import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ row: null as null | Record<string, unknown>, updateMany: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: { xeroSyncOperation: { findUnique: async () => db.row, updateMany: db.updateMany } } }));

import { returnOutboxRowToPending, UNCLAIMED } from "@/lib/xero-outbox-pending-request";

const CLAIMED_AT = "2026-06-30T00:00:00.000Z";
const QUEUED = { queueType: "SUPPLEMENTARY_INVOICE", bookingId: "booking_1", bookingModificationId: "mod_1", priceDiffCents: 9_000, changeFeeCents: 0, recordPayment: false };
const BODY = { invoices: [{ type: "ACCREC" }] };
const stamp = (firstSentAt: string | null) => ({
  createSending: { claimStartedAt: CLAIMED_AT, sentAt: null, firstSentAt, earlierSendUnanswered: firstSentAt !== null, key: "k", cents: 9_000, billedChangeIds: ["mod_1"] },
});

/** What the row holds once it is given back; `stored` where the request was not written. */
async function givenBack(row: { queueType: string | null; status?: string; requestPayload: unknown; startedAt?: Date; responsePayload?: unknown }, request: Parameters<typeof returnOutboxRowToPending>[0]["request"]) {
  db.row = { id: "op_1", status: "FAILED", correlationKey: "k", startedAt: new Date(CLAIMED_AT), ...row };
  db.updateMany.mockReset().mockResolvedValue({ count: 1 });
  const answer = await returnOutboxRowToPending({ operationId: "op_1", where: { status: "FAILED" }, data: UNCLAIMED, request });
  const { data } = db.updateMany.mock.calls[0]![0] as { data: Record<string, unknown> };
  expect(data.status).toBe("PENDING");
  expect(answer).toEqual({ outcome: "pending", requestWritten: "requestPayload" in data });
  return "requestPayload" in data ? data.requestPayload : row.requestPayload;
}

/** ALP-1125 (`INV-PAY-183`): what an extra invoice's row says of its sends as it goes back in the queue. */
describe("returnOutboxRowToPending on a supplementary invoice (ALP-1125)", () => {
  it.each([
    ["its own request", { keep: true } as const, { ...QUEUED, ...BODY }],
    ["the request the dispatch claimed", { keep: true, fallback: QUEUED } as const, BODY],
    ["a Retry's rebuilt request", { replace: { ...QUEUED, ...BODY, ...stamp(null) } }, { ...QUEUED, ...BODY }],
  ])("MUTATION: never sent, left with %s: its stamp and body both go, so the previous version's send is not hidden by them", async (_which, request, stored) => {
    expect(await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", requestPayload: { ...stored, ...stamp(null) } }, request)).toEqual(QUEUED);
  });

  it.each([
    ["its own request", { keep: true } as const, { ...QUEUED, ...BODY }],
    ["the request the dispatch claimed", { keep: true, fallback: QUEUED } as const, BODY],
  ])("MUTATION: sent once without an answer, left with %s: both stay, so nothing is sent beside it", async (_which, request, stored) => {
    expect(await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", requestPayload: { ...stored, ...stamp(CLAIMED_AT) } }, request)).toEqual({ ...QUEUED, ...BODY, ...stamp(CLAIMED_AT) });
  });

  it.each([["its own cooldown or Xero refused it", "RUNNING"], ["Xero refused it and the row failed", "FAILED"]])("MUTATION: never sent, but Xero has heard its key (%s): the body goes, and when it first heard the key stays for the next send (ALP-1154)", async (_which, status) => {
    const heard = { createSending: { ...stamp(null).createSending, keyFirstUsedAt: CLAIMED_AT } };
    const answer = await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", status, requestPayload: { ...QUEUED, ...BODY, ...heard }, responsePayload: { response: { statusCode: 429 } } }, { keep: true });
    expect(answer).toEqual({ ...QUEUED, ...heard });
  });

  it("MUTATION: a body with no stamp is the previous version's send, and stays", async () => {
    expect(await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", requestPayload: { ...QUEUED, ...BODY } }, { keep: true })).toEqual({ ...QUEUED, ...BODY });
  });

  it("MUTATION: a body beside another claim's stamp is the previous version's send too, and both stay (ALP-1154)", async () => {
    const stored = { ...QUEUED, ...BODY, ...stamp(null) };
    expect(await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", requestPayload: stored, startedAt: new Date("2026-06-30T01:00:00.000Z") }, { keep: true })).toEqual(stored);
  });

  it.each([["no stamp", {}], ["another claim's stamp", stamp(null)]])("MUTATION: a body with %s stays on a row our cooldown gives back from its own run (ALP-1154)", async (_which, sending) => {
    const stored = { ...QUEUED, ...BODY, ...sending };
    expect(await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", status: "RUNNING", requestPayload: stored, startedAt: new Date("2026-06-30T01:00:00.000Z") }, { keep: true })).toEqual(stored);
  });

  it("MUTATION: a body with no stamp that Xero itself refused raised nothing, so it goes and the row can be sent (ALP-1154)", async () => {
    expect(await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", requestPayload: { ...QUEUED, ...BODY }, responsePayload: { response: { statusCode: 400 } } }, { keep: true })).toEqual(QUEUED);
  });

  it.each([["its own claim", CLAIMED_AT, false], ["a later claim, whose contact lookup was refused", "2026-06-30T00:02:00.000Z", true]])("MUTATION: a refusal that ended %s: the send stays on the row: %s, %s (ALP-1154)", async (_which, startedAt, kept) => {
    const sent = { createSending: { ...stamp(CLAIMED_AT).createSending, sentAt: CLAIMED_AT, earlierSendUnanswered: false } };
    const stored = { ...QUEUED, ...BODY, ...sent };
    const answer = await givenBack({ queueType: "SUPPLEMENTARY_INVOICE", requestPayload: stored, startedAt: new Date(startedAt), responsePayload: { response: { statusCode: 400 } } }, { keep: true });
    expect(answer).toEqual(kept ? stored : QUEUED);
  });

  it("MUTATION: another queue type keeps what its handler recorded", async () => {
    const queued = { queueType: "BOOKING_INVOICE", bookingId: "booking_1" };
    const stored = { ...BODY, ...stamp(null) };
    expect(await givenBack({ queueType: "BOOKING_INVOICE", requestPayload: stored }, { keep: true, fallback: queued })).toEqual({ ...queued, ...stored });
  });

  it("MUTATION: a Retry's own row took the key first: the give-back is lost and nothing throws, except on the caller's own transaction", async () => {
    const taken = new Prisma.PrismaClientKnownRequestError("Unique constraint failed", { code: "P2002", clientVersion: "test" });
    db.row = { queueType: "SUPPLEMENTARY_INVOICE", requestPayload: QUEUED };
    db.updateMany.mockReset().mockRejectedValue(taken);
    const giveBack = { operationId: "op_1", where: { status: "FAILED" }, data: UNCLAIMED, request: { keep: true } } as const;
    await expect(returnOutboxRowToPending(giveBack)).resolves.toEqual({ outcome: "lost" });
    const store = { xeroSyncOperation: { findUnique: async () => db.row, updateMany: db.updateMany } } as unknown as Prisma.TransactionClient;
    await expect(returnOutboxRowToPending({ ...giveBack, store })).rejects.toBe(taken);
  });
});
