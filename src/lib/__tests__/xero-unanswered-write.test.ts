import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ rows: [] as Array<Record<string, unknown>>, links: [] as Array<Record<string, unknown>> }));
vi.mock("@/lib/prisma", async () => {
  const { matchesWhere } = await import("@/lib/__tests__/support/prisma-where");
  const matching = (where: Record<string, unknown>) => db.rows.filter((row) => matchesWhere(row, where));
  return {
    prisma: {
      xeroSyncOperation: {
        findFirst: async ({ where }: { where: Record<string, unknown> }) => matching(where)[0] ?? null,
        findUnique: async ({ where }: { where: Record<string, unknown> }) => matching(where)[0] ?? null,
        findMany: async ({ where }: { where: Record<string, unknown> }) => matching(where),
      },
      xeroObjectLink: { findMany: async ({ where }: { where: Record<string, unknown> }) => db.links.filter((link) => matchesWhere(link, where)) },
    },
  };
});

import { isXeroAppliedCreditOperationBusyError } from "@/lib/xero-applied-credit-operation-serialization";
import { XERO_REQUEUE_OPERATION_TYPE } from "@/lib/xero-hardening-shared";
import { ENDED_WITHOUT_AN_ANSWER_CODES, XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE, XERO_WRITE_UNANSWERED_ERROR_CODE } from "@/lib/xero-operation-error-codes";
import { XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE, XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE } from "@/lib/xero-operation-outbox-payload";
import { buildXeroOperationRequeueCorrelationKey } from "@/lib/xero-requeue-key";
import { assertNoUnansweredRefundNote, otherSendRetryRefusal, readNoteSettlement, findResolvedUnansweredCreate, findUnansweredCreateHolding, findUnansweredRefundNote, isUnansweredXeroCreate, mayRepeatAnUnansweredWrite, unansweredCreateRetryRefusal, unansweredInvoiceResolveRefusal } from "@/lib/xero-unanswered-write";

type Row = Parameters<typeof otherSendRetryRefusal>[0] & Parameters<typeof isUnansweredXeroCreate>[0];

/** ALP-1198 (`INV-INT-058`): what holds a document back after a create Xero never answered, and what lets it go. */
describe("a create Xero never answered (ALP-1198)", () => {
  const at = (minute: number) => new Date(Date.UTC(2026, 5, 10, 0, minute));
  const row = (id: string, over: Record<string, unknown> = {}) =>
    ({
      id, direction: "OUTBOUND", entityType: "INVOICE", operationType: "CREATE", queueType: "BOOKING_INVOICE", localModel: "Payment", localId: "payment_1",
      status: "PENDING", correlationKey: "booking-invoice:1", lastErrorCode: null, manuallyResolvedAt: null, xeroObjectId: null, requestPayload: null, responsePayload: null,
      createdAt: at(0), completedAt: null, ...over,
    }) as unknown as Row & Record<string, unknown>;
  const unanswered = (id: string, over: Record<string, unknown> = {}) =>
    row(id, { status: "FAILED", lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE, completedAt: at(1), ...over });
  const NOTE = { entityType: "CREDIT_NOTE", queueType: "REFUND_CREDIT_NOTE", requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 } };
  const requeueOf = (id: string, over: Record<string, unknown> = {}) =>
    row(`requeue_${id}`, { operationType: XERO_REQUEUE_OPERATION_TYPE, queueType: null, correlationKey: buildXeroOperationRequeueCorrelationKey(id), status: "SUCCEEDED", createdAt: at(5), completedAt: at(6), ...over });
  const copy = row("copy", { createdAt: at(10) });
  beforeEach(() => { db.rows = []; db.links = []; });

  /** ALP-1270: an officer's Retry sends a credit note again on a row of its own, so one document can have several failed rows. */
  describe("a document sent on more than one row", () => {
    const ACCOUNT = { entityType: "CREDIT_NOTE", queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", localModel: "BookingModification", localId: "edit_1" };
    const retryOf = (id: string, fields: object = {}) => ({ requestPayload: { retryOfOperationId: id, ...fields } });
    /** A refund note names what it refunds; an edit's account credit is queued under one key and retried under another. */
    const KINDS: Array<[string, Record<string, unknown>, object]> = [
      ["a refund note", NOTE, { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 }],
      ["a change's account credit note", ACCOUNT, {}],
    ];
    const sent = (kind: Record<string, unknown>, fields: object, originalCode: string) => {
      const original = unanswered("original", { ...kind, lastErrorCode: originalCode, correlationKey: "queued:1" });
      const last = unanswered("last", { ...kind, ...retryOf("original", fields), correlationKey: "sent:1", createdAt: at(20), completedAt: at(21) });
      db.rows = [original, last];
      return { original, last };
    };

    it.each(KINDS.flatMap(([name, kind, fields]) => ["429", "400", "503", XERO_WRITE_UNANSWERED_ERROR_CODE].map((code) => ({ name, kind, fields, code }))))(
      "MUTATION: $name whose first send ended $code: only the last row, which Xero never answered, may be retried", async ({ kind, fields, code }) => {
        const { original, last } = sent(kind, fields, code);
        for (const options of [{ unattended: false }, { unattended: true }]) expect(await unansweredCreateRetryRefusal(original as never, options)).toContain("operation last");
        expect(await unansweredCreateRetryRefusal(last as never, { unattended: false })).toBeNull();
        // And a copy the app queues by itself is held by the last one, whichever key it has.
        expect(await findUnansweredCreateHolding(row("copy", { ...kind, correlationKey: "queued:1", createdAt: at(30) }))).toMatchObject({ id: "last" });
      });

    it.each(KINDS)("MUTATION: %s: an officer's Resolve of the last row settles the first, and a mark made before the first was sent does not", async (_name, kind, fields) => {
      const { original, last } = sent(kind, fields, "429");
      db.rows = [original, { ...last, manuallyResolvedAt: at(30) }];
      expect(await otherSendRetryRefusal(original)).toContain("An officer has resolved the last send");
      db.rows = [original, { ...last, manuallyResolvedAt: at(-1) }];
      expect(await otherSendRetryRefusal(original)).toBeNull();
    });

    it("MUTATION: a resolved row that carries no such code settles a note of a fixed size, a refund request's own among them, and not one sized from what is uncovered", async () => {
      const resolvedOf = (kind: Record<string, unknown>, fields: object) => {
        const { original, last } = sent(kind, fields, "400");
        db.rows = [{ ...original, requestPayload: { ...(original.requestPayload as object | null), ...fields } }, { ...last, lastErrorCode: "400", manuallyResolvedAt: at(30) }];
        return otherSendRetryRefusal(db.rows[0] as never);
      };
      const refund = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 };
      expect(await resolvedOf(ACCOUNT, {})).toContain("An officer has resolved the last send");
      expect(await resolvedOf(NOTE, { ...refund, refundRequestId: "request_1" })).toContain("An officer has resolved the last send");
      expect(await resolvedOf(NOTE, refund)).toBeNull();
    });

    it.each([["unanswered", { status: "FAILED", lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE }], ["stuck running", { status: "RUNNING", lastErrorCode: null, completedAt: null, startedAt: new Date(0) }]])(
      "MUTATION: another hand-back's Retry under the same running total, %s, is never taken for a send of this one's note", async (_which, over) => {
        const task = (id: string, extra: object = {}) => ({ requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000, reviewTaskId: id, ...extra } });
        const failed = (id: string, more: object) => unanswered(id, { ...NOTE, lastErrorCode: "400", ...more });
        const first = failed("first", { ...task("a"), correlationKey: "total:5000" });
        db.rows = [first, failed("other", { ...task("b"), correlationKey: "queued:b" }), failed("others-retry", { ...task("b", { retryOfOperationId: "other" }), correlationKey: "total:5000", createdAt: at(20), completedAt: at(21), ...over })];
        expect(await otherSendRetryRefusal(first)).toBeNull();
        if (over.status === "FAILED") expect(await findUnansweredCreateHolding(first)).toMatchObject({ id: "others-retry", sameDocument: false });
        // It is still one of the other's.
        expect(await otherSendRetryRefusal(db.rows[1] as never)).toContain("others-retry");
      });

    it.each(KINDS)("MUTATION: %s: while a later send is stuck running, no other row is retried; a refund note's live one is waited for instead", async (_name, kind, fields) => {
      for (const code of ["400", XERO_WRITE_UNANSWERED_ERROR_CODE]) {
        const { original, last } = sent(kind, fields, code);
        const running = (minutes: number) => ({ ...last, status: "RUNNING", lastErrorCode: null, completedAt: null, startedAt: new Date(Date.now() - minutes * 60_000) });
        db.rows = [original, running(16)];
        expect(await otherSendRetryRefusal(original)).toContain("Operation last is sending this same document");
        db.rows = [original, running(1)];
        const live = await otherSendRetryRefusal(original);
        if (kind === NOTE) expect(live).toBeNull();
        else expect(live).toContain("Operation last is sending this same document");
      }
    });

    it("MUTATION: a note a later send made keeps the first from making another, while that note stands", async () => {
      const { original, last } = sent(ACCOUNT, {}, "400");
      db.rows = [original, { ...last, status: "SUCCEEDED", lastErrorCode: null, xeroObjectId: "note-1" }];
      db.links = [{ xeroObjectType: "CREDIT_NOTE", xeroObjectId: "note-1", active: true, metadata: null }];
      expect(await otherSendRetryRefusal(original)).toContain("made by another send, operation last");
      db.links = [{ ...db.links[0], metadata: { status: "VOIDED" } }];
      expect(await otherSendRetryRefusal(original)).toBeNull();
    });

    const NOTE_1 = { xeroObjectType: "CREDIT_NOTE", xeroObjectId: "note-1", active: true, metadata: null };
    const madeNote = { status: "SUCCEEDED", lastErrorCode: null, xeroObjectId: "note-1" };

    it.each([["after", at(25)], ["just before", at(19)]])("MUTATION: an earlier send whose note stands settles a refused Retry of it, though it finished %s that Retry's row was made", async (_which, completedAt) => {
      const { original, last } = sent(ACCOUNT, {}, "400");
      const refused = { ...last, lastErrorCode: "400" };
      db.rows = [{ ...original, ...madeNote, completedAt }, refused];
      db.links = [NOTE_1];
      expect(await otherSendRetryRefusal(refused)).toContain("operation original");
    });

    it.each([
      ["finished before the other was made", { completedAt: at(15) }, true],
      ["finished after it", { completedAt: at(25) }, false],
      ["left no finish time, and was made before it", { completedAt: null }, true],
      ["left no finish time, and was made after it", { completedAt: null, createdAt: at(25) }, false],
    ])("MUTATION: a card refund's note that %s: whether it may only share the other's key", async (_which, times, onlyShares) => {
      const refund = { ...NOTE, requestPayload: { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 } };
      const send = unanswered("earlier", { ...refund, ...madeNote, ...times }) as never;
      db.links = [NOTE_1];
      const { settles, mayOnlyShareAKey } = await readNoteSettlement([send]);
      const other = row("later", { ...refund, createdAt: at(20) }) as never;
      expect([mayOnlyShareAKey(send, other), settles(send, other)]).toEqual([onlyShares, !onlyShares]);
    });

    describe("a change's account credit note and its Retry from before ALP-1270, whose row says what it is in its key alone", () => {
      const key = (name: string, task = "") => `booking-mod:edit_1:${task}${name}:3000:v1`;
      const QUEUED = "mod-account-credit-note";
      const RETRIED = "mod-unapplied-credit-note";
      const EDIT = { entityType: "CREDIT_NOTE", localModel: "BookingModification", localId: "edit_1" };
      const queued = (id: string, over: object = {}) => unanswered(id, { ...EDIT, queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", correlationKey: key(QUEUED), lastErrorCode: "503", ...over });
      const retried = (id: string, over: object = {}) => unanswered(id, { ...EDIT, queueType: null, requestPayload: { creditNotes: [{}], refundAmountCents: 3000 }, correlationKey: key(RETRIED), createdAt: at(20), completedAt: at(21), lastErrorCode: "429", ...over });

      it("MUTATION: resolving either settles the other, and a review task's share of the change stays its own note", async () => {
        db.rows = [queued("first", { manuallyResolvedAt: at(30) }), retried("last")];
        expect(await otherSendRetryRefusal(db.rows[1] as never)).toContain("operation first");
        db.rows = [queued("first"), retried("last", { manuallyResolvedAt: at(30) })];
        expect(await otherSendRetryRefusal(db.rows[0] as never)).toContain("operation last");
        db.rows = [queued("first", { manuallyResolvedAt: at(30) }), retried("share", { correlationKey: key(RETRIED, "review-task:task_1:") })];
        expect(await otherSendRetryRefusal(db.rows[1] as never)).toBeNull();
      });
      it("MUTATION: an unanswered Retry holds a copy queued under the first name, and once resolved closes it", async () => {
        db.rows = [queued("first"), retried("last", { lastErrorCode: XERO_WRITE_UNANSWERED_ERROR_CODE })];
        const copy = row("copy", { ...EDIT, queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", correlationKey: key(QUEUED), createdAt: at(40) });
        expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "last" });
        const both = db.rows;
        db.rows = [both[1]!]; // The first row need not be there to tie them.
        expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "last" });
        db.rows = [both[0]!, { ...both[1]!, manuallyResolvedAt: at(30) }];
        expect(await findResolvedUnansweredCreate(copy)).toMatchObject({ id: "last" });
        expect(await findResolvedUnansweredCreate({ ...copy, correlationKey: key(QUEUED, "review-task:task_1:") } as never)).toBeNull();
      });
    });

    it("MUTATION: a note that is made but not yet applied keeps the first send from making another", async () => {
      const { original, last } = sent(ACCOUNT, {}, "400");
      db.rows = [original, { ...last, ...madeNote, status: "PARTIAL" }];
      db.links = [NOTE_1];
      expect(await otherSendRetryRefusal(original)).toContain("operation last");
    });

    it("MUTATION: a card refund's note is not refused because a note under its key was made, which may be another refund's; a refund request's own is", async () => {
      const refund = { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 };
      const refusalOf = (names: object) => {
        const { original, last } = sent(NOTE, { ...refund, ...names }, "400");
        db.rows = [{ ...original, requestPayload: { ...refund, ...names } }, { ...last, ...madeNote }];
        db.links = [NOTE_1];
        return otherSendRetryRefusal(db.rows[0] as never);
      };
      expect(await refusalOf({})).toBeNull();
      expect(await refusalOf({ refundRequestId: "request_1" })).toContain("made by another send");
    });

    describe("Retry all, where an older send of the note failed in doubt before such an ending had a code", () => {
      const inDoubt = { lastErrorCode: "503", responsePayload: { response: { statusCode: 503, body: {} } } };
      const retryAll = async (kind: Record<string, unknown>, fields: object, over: object = {}, ...more: Array<Record<string, unknown>>) => {
        const { original, last } = sent(kind, fields, "503");
        const older = { ...original, ...inDoubt, requestPayload: { ...fields, creditNotes: [{}] }, ...over };
        const refused = { ...last, lastErrorCode: "429", responsePayload: { response: { statusCode: 429, body: {} } } };
        db.rows = [older, refused, ...more];
        expect(await unansweredCreateRetryRefusal(refused as never, { unattended: false })).toBeNull();
        return unansweredCreateRetryRefusal(refused as never, { unattended: true });
      };
      it.each(KINDS)("MUTATION: %s is left out, though the row shown says 429, and an officer may still retry it alone", async (_name, kind, fields) => {
        expect(await retryAll(kind, fields)).toContain("operation original, which failed with an error of Xero's own");
      });
      it.each(KINDS)("MUTATION: %s goes where that send was refused, or never went out", async (_name, kind, fields) => {
        expect(await retryAll(kind, fields, { lastErrorCode: "400", responsePayload: { response: { statusCode: 400, body: {} } } })).toBeNull();
        expect(await retryAll(kind, fields, { requestPayload: fields })).toBeNull();
      });
      it("MUTATION: another refund's send in doubt does not stop this one", async () => {
        const task = (id: string) => ({ queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000, reviewTaskId: id });
        const other = unanswered("other", { ...NOTE, ...inDoubt, correlationKey: "queued:1", requestPayload: { ...task("b"), creditNotes: [{}] } });
        expect(await retryAll(NOTE, task("a"), { lastErrorCode: "400", responsePayload: { response: { statusCode: 400, body: {} } } }, other)).toBeNull();
      });
      it("MUTATION: nor does one that a send since has settled", async () => {
        const settling = unanswered("between", { ...ACCOUNT, requestPayload: { retryOfOperationId: "original" }, correlationKey: null, createdAt: at(5), manuallyResolvedAt: at(10) });
        expect(await retryAll(ACCOUNT, {}, {}, settling)).toBeNull();
      });
      it("MUTATION: once the officer has resolved that send, only a note sized from the payment goes on, and counts it", async () => {
        const { original, last } = sent(NOTE, { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 }, "503");
        const refused = { ...last, lastErrorCode: "429" };
        db.rows = [{ ...original, ...inDoubt, requestPayload: { ...(original.requestPayload as object), creditNotes: [{}] }, manuallyResolvedAt: at(30) }, refused];
        expect(await unansweredCreateRetryRefusal(refused as never, { unattended: true })).toBeNull();
      });
    });

    it("MUTATION: a later send that made the note but not its allocation may be retried, once the first is resolved", async () => {
      const { original, last } = sent(ACCOUNT, {}, XERO_WRITE_UNANSWERED_ERROR_CODE);
      const made = { ...last, status: "PARTIAL" as const, lastErrorCode: null, xeroObjectId: "note-1" };
      db.rows = [{ ...original, manuallyResolvedAt: at(30) }, made];
      expect(await otherSendRetryRefusal(made)).toBeNull();
    });

    it("another change's note, and an invoice that is retried on its own row, are not refused", async () => {
      const { last } = sent(ACCOUNT, {}, "400");
      expect(await otherSendRetryRefusal(row("other", { ...ACCOUNT, correlationKey: "queued:2" }))).toBeNull();
      expect(last.id).toBe("last");
      const invoice = unanswered("invoice");
      db.rows = [invoice];
      expect(await unansweredCreateRetryRefusal(invoice as never, { unattended: false })).toBeNull();
    });

    it("MUTATION: a refund note's officer Retry that is already running stops where a later send of the same note went unanswered", async () => {
      sent(NOTE, { queueType: "REFUND_CREDIT_NOTE", refundAmountCents: 5000 }, "429");
      db.rows.push(requeueOf("original", { status: "RUNNING", completedAt: null }), requeueOf("last", { status: "RUNNING", completedAt: null }));
      await expect(assertNoUnansweredRefundNote("payment_1", "requeue_original")).rejects.toMatchObject({ message: expect.stringContaining("last") });
      await expect(assertNoUnansweredRefundNote("payment_1", "requeue_last")).resolves.toBeUndefined();
    });
  });

  describe("a row that failed before an unclear ending had a code (ALP-1270)", () => {
    const old = (statusCode: number, body: unknown, over: object = {}) =>
      unanswered("old", { lastErrorCode: statusCode ? String(statusCode) : null, requestPayload: { invoices: [{}] }, responsePayload: { response: { statusCode, body } }, ...over });
    const inRetryAll = async (row: ReturnType<typeof old>) => {
      db.rows = [row];
      return (await unansweredCreateRetryRefusal(row as never, { unattended: true })) === null;
    };
    it.each([
      ["a 503", old(503, {})], ["a 408", old(408, {})], ["a dropped connection", old(0, "read ECONNRESET")],
      ["a dropped connection, wrapped as the outbox stores it", unanswered("old", { lastErrorCode: null, requestPayload: { creditNotes: [{}] }, responsePayload: { name: "Error", message: JSON.stringify({ response: { statusCode: 0, body: "socket hang up" } }) } })],
    ])("MUTATION: %s is left out of Retry all, and an officer may still retry it alone", async (_which, row) => {
      expect(await inRetryAll(row)).toBe(false);
      expect(await unansweredCreateRetryRefusal(row as never, { unattended: false })).toBeNull();
    });
    it.each([
      ["a refusal", old(400, {})], ["a rate limit", old(429, {})], ["a connection that never opened", old(0, "connect ETIMEDOUT 203.0.113.1:443")],
      ["a 503 to a look in Xero, before the invoice was sent", old(503, {}, { requestPayload: { queueType: "BOOKING_INVOICE" } })],
      ["an error of the app's own", unanswered("old", { lastErrorCode: null, requestPayload: { invoices: [{}] }, responsePayload: { name: "Error", message: "Database unavailable" } })],
      ["an invoice Xero is known to have", old(503, {}, { xeroObjectId: "inv-1" })],
      ["a joining fee, which looks in Xero first", old(503, {}, { queueType: "ENTRANCE_FEE_INVOICE" })],
    ])("%s goes with Retry all", async (_which, row) => expect(await inRetryAll(row)).toBe(true));
  });


  it.each([
    ["a booking invoice", {}],
    ["a group invoice", { queueType: "GROUP_SETTLEMENT_INVOICE", localModel: "GroupBookingSettlement", localId: "settle_1", correlationKey: "group:1" }],
    ["an account credit note", { entityType: "CREDIT_NOTE", queueType: "ACCOUNT_CREDIT_NOTE", correlationKey: "note:1" }],
    ["an allocation", { entityType: "ALLOCATION", operationType: "ALLOCATE", queueType: "APPLIED_CREDIT_ALLOCATION", correlationKey: "allocation:1" }],
  ])("MUTATION: holds a later copy of %s", async (_which, over) => {
    const later = row("copy", { ...over, createdAt: at(10) });
    db.rows = [unanswered("first", over), later];
    expect(await findUnansweredCreateHolding(later)).toEqual({ id: "first", sameDocument: true, refundNoteOf: null });
  });

  it.each([
    ["an update, which makes nothing new", { operationType: "UPDATE" }],
    ["a joining fee invoice, which looks in Xero first", { queueType: "ENTRANCE_FEE_INVOICE", correlationKey: "fee:1" }],
    ["a subscription invoice, which looks in Xero first", { queueType: XERO_OUTBOX_SUBSCRIPTION_INVOICE_TYPE }],
    ["an extra invoice, which has its own gate", { queueType: XERO_OUTBOX_SUPPLEMENTARY_INVOICE_TYPE }],
  ])("MUTATION: does not hold %s", async (_which, over) => {
    db.rows = [unanswered("first", over)];
    expect(await findUnansweredCreateHolding(row("copy", over))).toBeNull();
    expect(isUnansweredXeroCreate(unanswered("first", over))).toBe(false);
  });

  it("a refused Retry still holds a copy and stays out of Retry all", async () => {
    const first = unanswered("first", { lastErrorCode: "400", requestPayload: { createSending: { earlierSendUnanswered: true } } });
    db.rows = [first];
    expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
    expect(await unansweredCreateRetryRefusal(first as never, { unattended: true })).toContain("Retry all never sends it again");
    for (const over of [{ localModel: "BookingModification", queueType: null }, { status: "PARTIAL" }, { operationType: "UPDATE" }, { manuallyResolvedAt: at(8) }]) {
      expect(mayRepeatAnUnansweredWrite({ ...first, ...over })).toBe(false);
    }
  });

  it.each(ENDED_WITHOUT_AN_ANSWER_CODES)("MUTATION: %s holds a copy, keeps out of Retry all and, once resolved, stands for a later copy (ALP-1270)", async (lastErrorCode) => {
    const first = unanswered("first", { lastErrorCode });
    db.rows = [first];
    expect(isUnansweredXeroCreate(first)).toBe(true);
    expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
    expect(await unansweredCreateRetryRefusal(first as never, { unattended: true })).toContain("Retry all never sends it again");
    const note = { entityType: "CREDIT_NOTE", queueType: "ACCOUNT_CREDIT_NOTE", correlationKey: "note:1" };
    db.rows = [unanswered("first", { ...note, lastErrorCode, manuallyResolvedAt: at(8) })];
    expect(await findResolvedUnansweredCreate(row("copy", { ...note, createdAt: at(10) }))).toMatchObject({ id: "first" });
  });

  it.each(["GroupBookingSettlement", "Member", "MembershipSubscriptionCharge"])("MUTATION: Resolve is refused on a %s invoice while Retry can settle it, and allowed once it is marked non-replayable (ALP-1270)", (localModel) => {
    const held = { ...unanswered("first", { localModel, queueType: null, lastErrorCode: "ORPHANED_STALE_RUNNING" }), localModel, entityType: "INVOICE", xeroObjectId: null };
    expect(unansweredInvoiceResolveRefusal({ ...held, replayable: true })).toContain("cannot be marked resolved");
    expect(unansweredInvoiceResolveRefusal({ ...held, replayable: false })).toBeNull();
    // One that failed before the ending had a code: Xero's stored answer says the same, and a refusal does not.
    const before = (statusCode: number) => ({ ...held, lastErrorCode: String(statusCode), requestPayload: { invoices: [{}] }, responsePayload: { response: { statusCode, body: {} } }, replayable: true });
    expect(unansweredInvoiceResolveRefusal(before(503))).toContain("cannot be marked resolved");
    expect(unansweredInvoiceResolveRefusal(before(400))).toBeNull();
    // A subscription's row stores only its queue type, whatever it sent. A group's stores its request, so one that has none was never sent.
    const unstored = unansweredInvoiceResolveRefusal({ ...before(503), requestPayload: { queueType: "SUBSCRIPTION_INVOICE" } });
    if (localModel === "GroupBookingSettlement") expect(unstored).toBeNull();
    else expect(unstored).toContain("cannot be marked resolved");
  });

  it("MUTATION: a booking invoice whose row names what Xero made holds no copy and may go with Retry all, once the document itself is what failed (ALP-1270)", async () => {
    const named = { xeroObjectId: "inv-1", requestPayload: { invoiceNamedByApp: true } };
    const first = unanswered("first", named);
    db.rows = [first];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
    expect(await unansweredCreateRetryRefusal(first as never, { unattended: true })).toBeNull();
    // An id with no mark is another writer's, and a PARTIAL row's payment is still in doubt.
    db.rows = [unanswered("first", { xeroObjectId: "inv-1" })];
    expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
    const partial = unanswered("first", { ...named, status: "PARTIAL" });
    db.rows = [partial];
    expect(await unansweredCreateRetryRefusal(partial as never, { unattended: true })).toContain("Retry all never sends it again");
  });

  it.each([
    ["the document is another one", unanswered("first", { correlationKey: "booking-invoice:2" })],
    ["Xero refused the earlier create", unanswered("first", { lastErrorCode: "400" })],
    ["an officer resolved the earlier create", unanswered("first", { manuallyResolvedAt: at(8) })],
    ["the earlier create is running again", unanswered("first", { status: "RUNNING" })],
  ])("holds nothing when %s", async (_which, first) => {
    db.rows = [first];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
  });

  it("MUTATION: is settled by a run of the same document that came later, never by one that came before", async () => {
    db.rows = [unanswered("first"), row("later", { status: "SUCCEEDED", createdAt: at(5), completedAt: at(6) })];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
    db.rows = [row("earlier", { status: "SUCCEEDED", completedAt: at(0) }), unanswered("first")];
    expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
  });

  it("MUTATION: is settled by an officer's retry that succeeded since, not by one that is queued, failed, came before or was pressed before it was sent", async () => {
    db.rows = [unanswered("first"), requeueOf("first")];
    expect(await findUnansweredCreateHolding(copy)).toBeNull();
    for (const over of [{ status: "PENDING", completedAt: null }, { status: "FAILED" }, { completedAt: at(0) }, { createdAt: at(-1) }]) {
      db.rows = [unanswered("first"), requeueOf("first", over)];
      expect(await findUnansweredCreateHolding(copy)).toMatchObject({ id: "first" });
    }
  });

  it("MUTATION: a payment's refund notes hold each other, whatever their keys, and say whether it is the same note", async () => {
    db.rows = [unanswered("first", { ...NOTE, correlationKey: "note:1" })];
    expect(await findUnansweredCreateHolding(row("other", { ...NOTE, correlationKey: "note:2" }))).toEqual({ id: "first", sameDocument: false, refundNoteOf: "payment_1" });
    expect(await findUnansweredCreateHolding(db.rows[0] as Row)).toMatchObject({ sameDocument: true });
    expect(await findUnansweredCreateHolding(row("elsewhere", { ...NOTE, localId: "payment_2" }))).toBeNull();
  });

  it("MUTATION: a group settlement's invoices hold each other, whatever their keys, until the earlier one is settled", async () => {
    const GROUP = { queueType: "GROUP_SETTLEMENT_INVOICE", localModel: "GroupBookingSettlement", localId: "settle_1" };
    const next = row("next", { ...GROUP, correlationKey: "group:2", createdAt: at(10) });
    db.rows = [unanswered("first", { ...GROUP, correlationKey: "group:1" })];
    expect(await findUnansweredCreateHolding(next)).toEqual({ id: "first", sameDocument: false, refundNoteOf: null });
    expect(await findUnansweredCreateHolding(row("elsewhere", { ...GROUP, localId: "settle_2", correlationKey: "group:3" }))).toBeNull();
    // An officer found nothing in Xero and retried it: it finds itself replaced, raises nothing and ends SUCCEEDED.
    db.rows = [row("first", { ...GROUP, correlationKey: "group:1", status: "SUCCEEDED", completedAt: at(12) })];
    expect(await findUnansweredCreateHolding(next)).toBeNull();
  });

  it("MUTATION: a refund note Xero made, whose later step went unanswered, holds nothing; nor does an account credit note", async () => {
    db.rows = [unanswered("made", { ...NOTE, xeroObjectId: "note-in-xero" })];
    expect(await findUnansweredRefundNote("payment_1")).toBeNull();
    db.rows = [unanswered("credit", { ...NOTE, queueType: null, requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 5000 } })];
    expect(await findUnansweredRefundNote("payment_1")).toBeNull();
  });

  it("MUTATION: a refund note about to be sized waits for the unanswered one, spaced out, but an officer's retry of that one goes on", async () => {
    const running = { status: "RUNNING", completedAt: null };
    db.rows = [unanswered("first", NOTE), row("second", { ...NOTE, status: "FAILED", correlationKey: "note:2" }), requeueOf("first", running), requeueOf("second", running)];
    for (const requeue of [undefined, "requeue_second"]) {
      const refused = await assertNoUnansweredRefundNote("payment_1", requeue).catch((error: unknown) => error);
      expect(isXeroAppliedCreditOperationBusyError(refused)).toBe(true);
      expect(refused).toMatchObject({ waitCode: XERO_REFUND_NOTE_AWAITING_RESOLVE_CODE, message: expect.stringContaining("first") });
    }
    await expect(assertNoUnansweredRefundNote("payment_1", "requeue_first")).resolves.toBeUndefined();
    await expect(assertNoUnansweredRefundNote("payment_2")).resolves.toBeUndefined();
  });
});
