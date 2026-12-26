/**
 * ALP-1102 (`INV-INT-054`, `INV-INT-029`): what the reversal worker's record
 * decides of the invoice Xero just made, on a fake row and its links. The locks
 * and the transactions are proven on real PostgreSQL
 * (`card-refund-void-hand-resolved-reversal.realdb.test.ts`).
 */
import { randomUUID } from "node:crypto";
import type { XeroSyncOperation } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { TEST_XERO_CLAIMED_AT, xeroClaim } from "@/lib/__tests__/helpers/xero-claim";

type Row = Pick<XeroSyncOperation, "id" | "status" | "startedAt" | "completedAt" | "manuallyResolvedAt" | "lastErrorCode" | "lastErrorMessage" | "xeroObjectId" | "updatedAt"> & { requestPayload: unknown; responsePayload: unknown };
interface Link { localId: string; xeroObjectId: string; active: boolean; metadata: { closeTaskId: string; status?: string } }

const world = vi.hoisted(() => ({
  row: null as unknown,
  links: [] as unknown[],
  /** Runs before each write to the row, to stand in for another session. */
  beforeWrite: undefined as undefined | (() => void),
  /** How many of the next reads of the row fail, once the record itself has. */
  failingLooks: 0,
  /** How many of the trace's next reads of the row fail. */
  failingTraces: 0,
  record: undefined as undefined | (() => void),
  audit: vi.fn(),
  alert: vi.fn(),
}));

const row = () => world.row as Row;
const links = () => world.links as Link[];

vi.mock("@/lib/prisma", () => {
  const same = (a: unknown, b: unknown) => (a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b);
  const write = (data: Record<string, unknown>) => Object.assign(row(), Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined)));
  const db = {
    xeroSyncOperation: {
      findUnique: async () => {
        if (world.failingTraces > 0) {
          world.failingTraces -= 1;
          throw new Error("connection refused");
        }
        return row();
      },
      findUniqueOrThrow: async ({ select }: { select: Record<string, true> }) => {
        if (world.failingLooks > 0) {
          world.failingLooks -= 1;
          throw new Error("connection refused");
        }
        return Object.fromEntries(Object.keys(select).map((key) => [key, row()[key as keyof Row]]));
      },
      updateMany: async ({ where, data }: { where: Partial<Row>; data: Record<string, unknown> }) => {
        world.beforeWrite?.();
        if (!Object.entries(where).every(([key, value]) => same(row()[key as keyof Row], value))) return { count: 0 };
        write(data);
        return { count: 1 };
      },
      update: async ({ data }: { data: Record<string, unknown> }) => write(data),
    },
    xeroObjectLink: {
      findMany: async ({ where }: { where: { localId: string; metadata: { equals: string } } }) =>
        links().filter((link) => link.localId === where.localId && link.metadata.closeTaskId === where.metadata.equals),
      findFirst: async ({ where }: { where: { xeroObjectId: string } }) => links().find((link) => link.xeroObjectId === where.xeroObjectId) ?? null,
    },
  };
  return {
    prisma: {
      ...db,
      $transaction: async (run: (tx: typeof db) => Promise<unknown>) => {
        const before = { ...row() };
        try {
          world.record?.();
          return await run(db);
        } catch (error) {
          world.row = before;
          throw error;
        }
      },
    },
  };
});
vi.mock("@/lib/payment-transactions", () => ({ lockPaymentForRefundedTotal: async () => undefined, PAYMENT_ROW_WAIT_TRANSACTION_OPTIONS: {} }));
vi.mock("@/lib/xero-sync", () => ({
  sanitizeForJson: (value: unknown) => value,
  upsertXeroObjectLink: async (link: Omit<Link, "active">) => void links().push({ ...link, active: true }),
}));
vi.mock("@/lib/audit", () => ({ createAuditLog: (...args: unknown[]) => world.audit(...args) }));
vi.mock("@/lib/club-format-server", async () => ({ clubFormatValues: async () => (await import("./support/club-format-fixture")).CLUB_FORMAT_TEST }));
vi.mock("@/lib/admin-alert-once-replayable", () => ({ sendReplayableAdminAlertOnceEver: (...args: unknown[]) => world.alert(...args) }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));

import { redactSensitiveText } from "@/lib/redact-sensitive-json";
import { namedReversalInvoiceId, responsePayloadStating, saysNoReversalInvoiceWasMade } from "@/lib/xero-card-refund-reversal-outbox";
import { explainXeroFailure } from "@/lib/xero-failure-explanation";
import { recordCreatedReversalInvoice, ReversalInvoiceNotRecordedError } from "@/lib/xero-reversal-invoice-record";
import { ReversalInvoiceRecordFailedError, unrecordedReversalInvoiceMessage } from "@/lib/xero-unrecorded-reversal-invoice";

const CODE = "REVERSAL_INVOICE_UNRECORDED";
const RESOLVED_AT = new Date("2026-06-30T00:00:00.000Z");
const LATE = { invoiceId: "inv-late", invoiceNumber: ["INV", "20260001"].join("-") };
const REVERSAL = { bookingId: "booking-1", paymentId: "pay-1", closeTaskId: "close-1", amountCents: 3_000 };

const run = () => recordCreatedReversalInvoice({ claim: xeroClaim("op-1"), reversal: REVERSAL, ...LATE, documentDate: "2026-07-01", requestPayload: { sent: true } });
const failure = async () => run().then(() => null, (error: unknown) => error as Error);
const linkOf = (xeroObjectId: string, over: Partial<Link> = {}): Link => ({ localId: "pay-1", xeroObjectId, active: true, metadata: { closeTaskId: "close-1" }, ...over });
const VOIDED = { closeTaskId: "close-1", status: "VOIDED" };
const failsTheRecord = () => { world.record = () => { throw new Error("canceling statement due to lock timeout"); }; };
const alertKeys = () => world.alert.mock.calls.map(([alert]) => (alert as { key: string }).key);
const alerted = () => JSON.stringify(world.alert.mock.calls);

beforeEach(() => {
  world.row = {
    id: "op-1", status: "RUNNING", startedAt: TEST_XERO_CLAIMED_AT, completedAt: null, manuallyResolvedAt: null,
    lastErrorCode: null, lastErrorMessage: null, xeroObjectId: null, updatedAt: TEST_XERO_CLAIMED_AT, requestPayload: {}, responsePayload: null,
  } satisfies Row;
  world.links = [];
  world.beforeWrite = undefined;
  world.failingLooks = 0;
  world.failingTraces = 0;
  world.record = undefined;
  world.audit.mockReset();
  world.alert.mockReset();
});

describe("recording the reversal invoice Xero just made (ALP-1102)", () => {
  it("links it and says nothing more of an invoice the row named before", async () => {
    Object.assign(row(), { lastErrorCode: CODE, lastErrorMessage: "Do not retry.", responsePayload: responsePayloadStating({ kept: 1 }, { unrecordedInvoiceId: "inv-late" }) });
    await run();
    expect(links()).toMatchObject([{ xeroObjectId: "inv-late", metadata: { closeTaskId: "close-1", amountCents: 3_000 } }]);
    expect(row()).toMatchObject({ status: "RUNNING", lastErrorCode: null, lastErrorMessage: null, responsePayload: { kept: 1 }, requestPayload: { sent: true } });
    expect(namedReversalInvoiceId(row().responsePayload)).toBeNull();
    expect(world.alert).not.toHaveBeenCalled();
  });

  it("MUTATION: takes a row the naming run failed for its own, so its receipt's failure lands and the late failure of the other run does not", async () => {
    Object.assign(row(), { status: "FAILED", startedAt: null, lastErrorCode: CODE, responsePayload: responsePayloadStating(null, { unrecordedInvoiceId: "inv-late" }) });
    await run();
    expect(row()).toMatchObject({ status: "FAILED", startedAt: TEST_XERO_CLAIMED_AT, lastErrorCode: null });
  });

  it("MUTATION: leaves the claim of a run that still holds the row alone", async () => {
    const theirs = new Date("2026-07-01T00:10:00.000Z");
    Object.assign(row(), { startedAt: theirs, responsePayload: responsePayloadStating(null, { unrecordedInvoiceId: "inv-late" }) });
    await run();
    expect(row()).toMatchObject({ status: "RUNNING", startedAt: theirs });
  });

  it("MUTATION: tells the officers of a different invoice the row named, which it names no longer", async () => {
    Object.assign(row(), { lastErrorCode: CODE, responsePayload: responsePayloadStating(null, { unrecordedInvoiceId: "inv-first" }) });
    await run();
    expect(links()).toMatchObject([{ xeroObjectId: "inv-late" }]);
    expect(namedReversalInvoiceId(row().responsePayload)).toBeNull();
    expect(alerted()).toContain("invoice for $30.00 (Xero id inv-first");
    expect(alerted()).toContain("Open this one in Xero and void it if it is still live");
    // The key of the alert sent when it was named would keep this one from going out.
    expect(alertKeys()).toEqual(["xero-success-after-resolution:op-1:replaced:inv-first"]);
  });

  it.each([
    { when: "the record stands down", fails: false },
    { when: "the record fails", fails: true },
  ])("MUTATION: tells the officers of the invoice an answered row named before this one, when $when", async ({ fails }) => {
    Object.assign(row(), { status: "FAILED", manuallyResolvedAt: RESOLVED_AT, lastErrorCode: CODE, responsePayload: responsePayloadStating(null, { unrecordedInvoiceId: "inv-first" }) });
    if (fails) failsTheRecord();
    expect(await failure()).toMatchObject({ outcome: "resolved-by-hand" });
    expect(namedReversalInvoiceId(row().responsePayload)).toBe("inv-late");
    expect(alertKeys()).toEqual(["xero-success-after-resolution:op-1:replaced:inv-first", "xero-success-after-resolution:op-1:inv-late"]);
  });

  it("MUTATION: says nothing of a different invoice that reverses another failed refund", async () => {
    Object.assign(row(), { lastErrorCode: CODE, responsePayload: responsePayloadStating(null, { unrecordedInvoiceId: "inv-first" }) });
    world.links = [linkOf("inv-first", { localId: "pay-2", metadata: { closeTaskId: "close-2" } })];
    await run();
    expect(world.alert).not.toHaveBeenCalled();
  });

  it("is content when an earlier run linked this very invoice", async () => {
    world.links = [linkOf("inv-late")];
    await run();
    expect(links()).toHaveLength(1);
    expect(world.alert).not.toHaveBeenCalled();
  });

  it("stands down, with nobody told, when an officer gave this very invoice", async () => {
    Object.assign(row(), { status: "FAILED", manuallyResolvedAt: RESOLVED_AT });
    world.links = [linkOf("inv-late")];
    expect(await failure()).toMatchObject({ outcome: "same-invoice", closeHasAnother: false });
    expect(world.audit).not.toHaveBeenCalled();
    expect(world.alert).not.toHaveBeenCalled();
  });

  /** With two live, Xero ends short: the one kept is recorded, whichever it is, then the other is voided. */
  const KEEP_ONE = 'give the number of the one you are keeping: this one, or another you made in its place. Then void any other that is still live';
  it.each([
    ["live", [linkOf("inv-other")], "another-invoice", "void this one"],
    ["live, its link off", [linkOf("inv-other", { active: false })], "another-invoice", "void this one"],
    ["voided", [linkOf("inv-other", { active: false, metadata: VOIDED })], "voided-invoice", KEEP_ONE],
    ["voided, its link on again", [linkOf("inv-other", { metadata: VOIDED })], "voided-invoice", KEEP_ONE],
    // ALP-1160: made again by an officer, and that one voided too or not.
    ["one voided and one live", [linkOf("inv-first", { active: false, metadata: VOIDED }), linkOf("inv-other")], "another-invoice", "void this one"],
    ["two voided", [linkOf("inv-first", { active: false, metadata: VOIDED }), linkOf("inv-other", { active: false, metadata: { closeTaskId: "close-1", status: "DELETED" } })], "voided-invoice", KEEP_ONE],
  ])("MUTATION: stands down beside another of the close's (%s), and names itself to the officers", async (_state, held, outcome, advice) => {
    world.links = [...held];
    expect(await failure()).toMatchObject({ outcome, closeHasAnother: true });
    expect(links()).toHaveLength(held.length);
    expect(row().lastErrorCode).toBeNull();
    expect(alerted()).toContain("inv-late");
    expect(alerted()).toContain(advice);
    expect(alerted().includes("press Retry to finish it")).toBe(outcome === "another-invoice");
  });

  it("takes back a none-was-made and names itself, on a row an officer resolved", async () => {
    Object.assign(row(), { status: "FAILED", startedAt: null, manuallyResolvedAt: RESOLVED_AT, responsePayload: responsePayloadStating(null, { noneMadeAt: RESOLVED_AT }) });
    expect(await failure()).toMatchObject({ outcome: "resolved-by-hand", closeHasAnother: false });
    expect(saysNoReversalInvoiceWasMade(row())).toBe(false);
    expect(namedReversalInvoiceId(row().responsePayload)).toBe("inv-late");
    expect(row()).toMatchObject({ lastErrorCode: CODE, xeroObjectId: null, manuallyResolvedAt: RESOLVED_AT });
    expect(links()).toEqual([]);
    expect(alerted()).toContain("Do not retry the operation");
  });

  it("does not take an invoice that reverses another failed refund, and asks for one of its own", async () => {
    world.links = [linkOf("inv-late", { localId: "pay-2", metadata: { closeTaskId: "close-2" } })];
    const error = await failure();
    expect(error).toBeInstanceOf(ReversalInvoiceRecordFailedError);
    expect(error!.message).toContain("already on record for another failed refund");
    expect(links()).toHaveLength(1);
    expect(row()).toMatchObject({ status: "FAILED", lastErrorCode: CODE });
    expect(alerted()).toContain("Do not void it");
    expect(alerted()).toContain("make another in Xero for this one");
  });

  it.each([
    { when: "nobody has answered", manuallyResolvedAt: null, startedAt: null, outcome: undefined },
    // The app's last release could still queue such a row again.
    { when: "this run holds", manuallyResolvedAt: null, startedAt: TEST_XERO_CLAIMED_AT, outcome: undefined },
    { when: "an officer resolved", manuallyResolvedAt: RESOLVED_AT, startedAt: null, outcome: "resolved-by-hand" },
  ])("MUTATION: another refund's invoice never takes this refund's own off a row $when, or has the officers void it", async ({ manuallyResolvedAt, startedAt, outcome }) => {
    const named = { lastErrorCode: CODE, lastErrorMessage: unrecordedReversalInvoiceMessage("inv-first", false), responsePayload: responsePayloadStating({ kept: 1 }, { unrecordedInvoiceId: "inv-first" }) };
    Object.assign(row(), { status: startedAt ? "RUNNING" : "FAILED", startedAt, manuallyResolvedAt, ...named });
    world.links = [linkOf("inv-late", { localId: "pay-2", metadata: { closeTaskId: "close-2" } })];
    expect((await failure() as { outcome?: string }).outcome).toBe(outcome);
    // No claim is left on it, so the worker's own failure lands on nothing.
    expect(row()).toMatchObject({ status: "FAILED", startedAt: null, manuallyResolvedAt, ...named });
    expect(alertKeys()).toEqual(["xero-success-after-resolution:op-1:inv-late"]);
    expect(alerted()).toContain("If the operation names a different invoice, that one is this refund's: record its number instead");
  });
});

describe("the look at the row after a record that failed (ALP-1102)", () => {
  beforeEach(failsTheRecord);

  it("fails the row at once under its own code, naming the invoice", async () => {
    const error = await failure();
    expect(error).toMatchObject({ code: CODE, invoiceId: "inv-late" });
    expect(row()).toMatchObject({ status: "FAILED", completedAt: expect.any(Date), startedAt: TEST_XERO_CLAIMED_AT, lastErrorCode: CODE, xeroObjectId: null });
    expect(namedReversalInvoiceId(row().responsePayload)).toBe("inv-late");
    expect(row().lastErrorMessage).toBe(error!.message);
  });

  it.each([{ namesItsOwn: false }, { namesItsOwn: true }])("MUTATION: sees for itself that the invoice reverses another failed refund, whatever failed the record (its own named: $namesItsOwn)", async ({ namesItsOwn }) => {
    if (namesItsOwn) Object.assign(row(), { status: "FAILED", startedAt: null, lastErrorCode: CODE, responsePayload: responsePayloadStating(null, { unrecordedInvoiceId: "inv-first" }) });
    world.links = [linkOf("inv-late", { localId: "pay-2", metadata: { closeTaskId: "close-2" } })];
    expect((await failure())!.message).toContain("already on record for another failed refund");
    expect(namedReversalInvoiceId(row().responsePayload)).toBe(namesItsOwn ? "inv-first" : "inv-late");
    expect(alertKeys()).toEqual(["xero-success-after-resolution:op-1:inv-late"]);
    expect(alerted()).toContain("Do not void it");
  });

  it("takes another run's claim off the row, so nothing of that run lands over the name", async () => {
    row().startedAt = new Date("2026-07-01T00:10:00.000Z");
    await failure();
    expect(row()).toMatchObject({ status: "FAILED", startedAt: null });
  });

  it("names the invoice on a resolved row and leaves how that row ended alone", async () => {
    Object.assign(row(), { status: "PARTIAL", startedAt: null, manuallyResolvedAt: RESOLVED_AT });
    expect(await failure()).toMatchObject({ outcome: "resolved-by-hand" });
    expect(row()).toMatchObject({ status: "PARTIAL", completedAt: null, lastErrorCode: CODE });
  });

  it("finds a commit whose answer was lost: recorded, and nobody told", async () => {
    world.links = [linkOf("inv-late")];
    await run();
    expect(row().status).toBe("RUNNING");
    expect(world.alert).not.toHaveBeenCalled();
  });

  it("finds that an officer gave this very invoice meanwhile", async () => {
    world.links = [linkOf("inv-late")];
    row().manuallyResolvedAt = RESOLVED_AT;
    expect(await failure()).toMatchObject({ outcome: "same-invoice" });
    expect(row().lastErrorCode).toBeNull();
  });

  it("finds another invoice given for the close meanwhile, and names nothing on the row", async () => {
    world.links = [linkOf("inv-other")];
    row().manuallyResolvedAt = RESOLVED_AT;
    expect(await failure()).toMatchObject({ outcome: "another-invoice" });
    expect(row().lastErrorCode).toBeNull();
  });

  it("reads again a row that changed under its write", async () => {
    let changes = 1;
    world.beforeWrite = () => {
      if (changes-- > 0) Object.assign(row(), { status: "FAILED", manuallyResolvedAt: RESOLVED_AT, updatedAt: new Date("2026-07-01T00:00:01.000Z") });
    };
    expect(await failure()).toMatchObject({ outcome: "resolved-by-hand" });
    expect(namedReversalInvoiceId(row().responsePayload)).toBe("inv-late");
  });

  it("waits after a look that failed, and looks again", async () => {
    vi.useFakeTimers();
    try {
      world.failingLooks = 1;
      const settled = failure();
      await vi.advanceTimersByTimeAsync(999);
      expect(row().lastErrorCode).toBeNull();
      await vi.advanceTimersByTimeAsync(1);
      expect(await settled).toBeInstanceOf(ReversalInvoiceRecordFailedError);
      expect(row().lastErrorCode).toBe(CODE);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("and once more, when none of those looks could say how the row stands", () => {
    beforeEach(() => {
      vi.useFakeTimers();
      world.failingLooks = 3;
      return () => void vi.useRealTimers();
    });
    /** What the row is by the last look, set as the officers are told: a look before that never sees it. */
    const byTheLastLook = (change: () => void) => world.alert.mockImplementation(change);
    const afterThePauses = async <T>(settled: Promise<T>) => {
      await vi.advanceTimersByTimeAsync(2_000);
      return settled;
    };
    const TOLD_ONCE = ["xero-success-after-resolution:op-1:inv-late"];

    it("MUTATION: finds the invoice on record: the run goes on to its receipt, and the row is not named", async () => {
      byTheLastLook(() => links().push(linkOf("inv-late")));
      expect(await afterThePauses(failure())).toBeNull();
      expect(row()).toMatchObject({ status: "RUNNING", lastErrorCode: null });
      expect(namedReversalInvoiceId(row().responsePayload)).toBeNull();
      expect(alertKeys()).toEqual(TOLD_ONCE);
    });

    it.each([
      { outcome: "same-invoice", link: linkOf("inv-late"), resolved: true, code: null },
      { outcome: "another-invoice", link: linkOf("inv-other"), resolved: true, code: null },
      { outcome: "voided-invoice", link: linkOf("inv-other", { active: false, metadata: VOIDED }), resolved: false, code: null },
      { outcome: "resolved-by-hand", link: null, resolved: true, code: CODE },
    ])("MUTATION: finds it settled meanwhile ($outcome), and tells nobody twice", async ({ outcome, link, resolved, code }) => {
      byTheLastLook(() => {
        if (link) links().push(link);
        if (resolved) Object.assign(row(), { status: "FAILED", manuallyResolvedAt: RESOLVED_AT });
      });
      const error = await afterThePauses(failure());
      expect(error).toBeInstanceOf(ReversalInvoiceNotRecordedError);
      expect(error).toMatchObject({ outcome });
      expect(row().lastErrorCode).toBe(code);
      expect(alertKeys()).toEqual(TOLD_ONCE);
    });

    it("MUTATION: finds nothing on record: names the invoice on the row, and still tells of one it named before", async () => {
      row().responsePayload = responsePayloadStating(null, { unrecordedInvoiceId: "inv-first" });
      expect(await afterThePauses(failure())).toBeInstanceOf(ReversalInvoiceRecordFailedError);
      expect(row()).toMatchObject({ status: "FAILED", startedAt: TEST_XERO_CLAIMED_AT, lastErrorCode: CODE });
      expect(namedReversalInvoiceId(row().responsePayload)).toBe("inv-late");
      expect(alertKeys()).toEqual([...TOLD_ONCE, "xero-success-after-resolution:op-1:replaced:inv-first"]);
    });

    it.each([
      { finds: "another on record", outcome: "another-invoice", link: linkOf("inv-other"), advice: "the one on record is the one the app counts" },
      { finds: "it on record for another refund", outcome: undefined, link: linkOf("inv-late", { localId: "pay-2", metadata: { closeTaskId: "close-2" } }), advice: "Do not void it" },
    ])("MUTATION: tells the officers what it finds ($finds), when the report before it could not read the row and told nobody", async ({ outcome, link, advice }) => {
      world.failingTraces = 1;
      world.links = [link];
      expect((await afterThePauses(failure()) as { outcome?: string }).outcome).toBe(outcome);
      expect(alertKeys()).toEqual(TOLD_ONCE);
      expect(alerted()).toContain(advice);
    });

    it("MUTATION: fails too: still throws the code for the worker to fail its row with, the officers told once", async () => {
      world.failingLooks = 4;
      expect(await afterThePauses(failure())).toMatchObject({ code: CODE, invoiceId: "inv-late" });
      expect(world.failingLooks).toBe(0);
      expect(row()).toMatchObject({ status: "RUNNING", lastErrorCode: null });
      expect(alertKeys()).toEqual(TOLD_ONCE);
      expect(alerted()).toContain("marking it failed first if it still shows as running");
      // It cannot know yet: another refund's invoice must not be voided on this alert's word.
      expect(alerted()).toContain("on record for another failed refund, ask the treasurer before you void this one");
    });
  });
});

describe("what the texts name (ALP-1102)", () => {
  it("never carries the invoice's number, whose digits would blank the whole text", async () => {
    failsTheRecord();
    const error = await failure();
    const texts = [error!.message, row().lastErrorMessage!, alerted(), (world.audit.mock.calls[0]![0] as { details: string }).details];
    for (const text of texts) {
      expect(text).toContain("inv-late");
      expect(text).not.toContain(LATE.invoiceNumber);
    }
    expect(world.audit.mock.calls[0]![0]).toMatchObject({ metadata: { invoiceNumber: LATE.invoiceNumber } });
  });

  it("survives the redactor with any Xero id, and the explanation still links to the invoice", () => {
    for (let i = 0; i < 3_000; i += 1) {
      const id = randomUUID();
      for (const anotherRefunds of [false, true]) {
        const message = unrecordedReversalInvoiceMessage(id, anotherRefunds);
        expect(redactSensitiveText(message)).toBe(message);
        expect(explainXeroFailure({ message, code: CODE }).xeroLink?.url).toContain(id);
      }
    }
  });

  it("is an error the queue can tell from any other", () => {
    const invoice = { claim: xeroClaim("op-1"), reversal: REVERSAL, ...LATE, documentDate: "2026-07-01", requestPayload: {} };
    expect(new ReversalInvoiceNotRecordedError("same-invoice", invoice).message).toContain("Nothing more to do");
    expect(new ReversalInvoiceNotRecordedError("resolved-by-hand", invoice).message).toContain("Do not retry");
  });
});
