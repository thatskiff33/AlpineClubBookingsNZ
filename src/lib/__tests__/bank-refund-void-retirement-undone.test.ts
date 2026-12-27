/**
 * #5678 (`INV-PAY-189`): the "retirement-undone" close of a bank refund to re-confirm, inside its completion's
 * transaction (`recordBankRefundVoidAnswerInTransaction`). The $120.00 refund's note CN-0456 was retired by mistake;
 * Undo retirement closes the follow-up, and this is what that close writes and refuses.
 *
 * The real-database suite (`xero-refund-note-undo-retirement.realdb.test.ts`) proves the rows against PostgreSQL. Here
 * the claim module's reads and writes and the link funnel are faked at their module boundary, so each decision is
 * pinned in the money coverage job too: the order of the re-checks under the locks, which follow-up takes the note
 * back, which other links go with it, and that the follow-up's key is freed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

type Link = { id: string; localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; xeroObjectNumber: string | null; role: string; active: boolean; metadata: Record<string, unknown> };

const h = vi.hoisted(() => ({
  /** Every faked write and locked re-check, in the order the completion made them. */
  calls: [] as string[],
  links: [] as unknown[],
  followUps: [] as { id: string }[],
  replaced: null as null | ((input: { link: { id: string } }) => void),
  written: null as null | { active: boolean; metadata: Record<string, unknown> },
  upserts: [] as { metadata: Record<string, unknown>; active: boolean; role: string; localId: string }[],
}));

vi.mock("@/lib/xero-api-client", () => ({ XeroDailyLimitError: class extends Error {}, getAuthenticatedXeroClient: vi.fn(), callXeroApi: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("@/lib/xero-inbound/credit-note", () => ({ reconcileXeroCreditNote: vi.fn() }));
vi.mock("@/lib/xero-error-alert", () => ({ notifyXeroSyncError: vi.fn() }));
vi.mock("@/lib/xero-operation-outbox", () => ({ enqueueXeroRefundCreditNoteOperation: vi.fn(async () => { h.calls.push("queue a fresh note"); return { queueOperationId: "op-1", message: "" }; }) }));
vi.mock("@/lib/xero-refund-note-retirement-claim", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-refund-note-retirement-claim")),
  storedRefundNoteLinks: vi.fn(async () => h.links),
  followUpsOfRetiredNote: vi.fn(async () => h.followUps),
  refuseReplacedRetiredNote: vi.fn(async (_tx: unknown, input: { link: { id: string }; amountCents: number; completingTaskId?: string }) => {
    h.calls.push(`replaced? ${input.link.id} for ${input.amountCents}${input.completingTaskId ? ` closing ${input.completingTaskId}` : ""}`);
    h.replaced?.(input);
  }),
  claimRetiredRefundNoteLink: vi.fn(async (_tx: unknown, link: { id: string }) => { h.calls.push(`claim ${link.id}`); }),
  reopenRetiredNoteForPicks: vi.fn(async (_tx: unknown, link: { id: string }) => { h.calls.push(`reopen ${link.id} for picks`); }),
  recordRetirementUndoneBy: vi.fn(async (_tx: unknown, _by: unknown, _note: unknown, lifted: { id: string }[]) => { h.calls.push(`record who undid ${lifted.map((link) => link.id).join(", ")}`); }),
  restoreRetiredRefundNoteLinks: vi.fn(async (_tx: unknown, links: { id: string }[], given: { amountCents: number }, format: unknown, completingTaskId?: string) => {
    if (links.length > 0) h.calls.push(`restore ${links.map((link) => link.id).join(", ")} for ${given.amountCents} closing ${completingTaskId}${format ? "" : " with no format"}`);
  }),
}));
// The refunded total, decided again once every link of the note is live.
vi.mock("@/lib/xero-inbound/retire-unlisted-credit-note-allocations", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-inbound/retire-unlisted-credit-note-allocations")),
  decideBankTransferRefundedTotal: vi.fn(async (_tx: unknown, payment: { id: string; creditNoteId: string }) => { h.calls.push(`decide the total of ${payment.id} with ${payment.creditNoteId}`); }),
}));
vi.mock("@/lib/xero-sync", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/xero-sync")),
  // The link funnel: by default it writes the reading it was handed, as a live row.
  upsertXeroObjectLink: vi.fn(async (link: { metadata: Record<string, unknown>; active: boolean; role: string; localId: string }) => {
    h.calls.push(`write ${link.localId}:${link.role}`);
    h.upserts.push(link);
    return h.written ?? { id: "link-own", active: link.active, metadata: link.metadata };
  }),
}));

const { recordBankRefundVoidAnswerInTransaction } = await import("@/lib/bank-refund-void-answer");
const { CLUB_FORMAT_TEST } = await import("@/lib/__tests__/support/club-format-fixture");
const { ManualBookingPaymentError } = await import("@/lib/manual-booking-payment-error");

const PAYMENT = "pay-1";
const NOTE_ID = "cn-1";
const TASK = "task-1";
const RETIRED_AT = "2026-06-30T00:00:00.000Z";
/** CN-0456 as Xero holds it now: live, for the $120.00 the retired link recorded. */
const note = { creditNoteId: NOTE_ID, creditNoteNumber: "CN-0456", amountCents: 12_000, status: "AUTHORISED", total: 120, updatedDateUTC: "2026-06-30T21:15:04.123Z" };
const retiredMetadata = (status = "DELETED") => ({
  status, total: 120, amountCents: 12_000,
  retiredNotFoundInXero: { tenantId: ["tenant", "club"].join("-"), organisationName: "Example Club", actorId: "officer-1", recounted: true, retiredAt: RETIRED_AT },
});
const link = (over: Partial<Link> = {}): Link => ({
  id: "link-own", localModel: "Payment", localId: PAYMENT, xeroObjectType: "CREDIT_NOTE", xeroObjectId: NOTE_ID, xeroObjectNumber: "CN-0456",
  role: "REFUND_CREDIT_NOTE", active: false, metadata: retiredMetadata(), ...over,
});

const by = { actorId: "officer-2", reason: "Retired against the wrong organisation", bookingId: "booking-1", organisationName: "Example Club", tenantId: ["tenant", "club"].join("-") };

/** The completion's transaction: only the follow-up's own key is written through it here. */
function fakeTx() {
  const update = vi.fn(async (args: { where: { id: string }; data: { occurrenceKey: string } }) => { h.calls.push(`key ${args.where.id} -> ${args.data.occurrenceKey}`); });
  return { tx: { manualRefundTask: { update } } as never, update };
}
const task = (occurrenceKey = `bank-refund-void:${PAYMENT}:${NOTE_ID}`) => ({
  id: TASK, kind: "CANCELLED_BOOKING_HAND_BACK" as const, occurrenceKey, reviewContext: null, booking: { payment: { xeroInvoiceId: "inv-1" } },
});
const route = (over: Record<string, unknown> = {}) => ({ kind: "local-allocation", paymentId: PAYMENT, refundCents: 12_000, ...over });
const undo = (tx: never, over: { route?: ReturnType<typeof route> | null; task?: ReturnType<typeof task> } = {}) =>
  recordBankRefundVoidAnswerInTransaction({
    task: over.task ?? task(), route: over.route === undefined ? route() : over.route, answer: { answer: "retirement-undone", note, by }, actingMemberId: "officer-2", format: CLUB_FORMAT_TEST, store: tx,
  });
async function refusal(run: Promise<void>) {
  const error = await run.then(() => { throw new Error("expected the undo to be refused"); }, (thrown: unknown) => thrown);
  expect(error).toBeInstanceOf(ManualBookingPaymentError);
  return { message: (error as Error).message, status: (error as { status: number }).status };
}

beforeEach(() => {
  h.calls.length = 0; h.upserts.length = 0;
  h.links = [link()]; h.followUps = [{ id: TASK }]; h.replaced = null; h.written = null;
});

describe("closing a refund to re-confirm because its note's retirement was undone (#5678, INV-PAY-189)", () => {
  it("re-checks under the locks, claims the retired link, writes CN-0456 live as this follow-up's $120.00 note, and frees the follow-up's key", async () => {
    const { tx } = fakeTx();
    await undo(tx);
    expect(h.calls).toEqual([
      `replaced? link-own for 12000 closing ${TASK}`,
      "claim link-own",
      `write ${PAYMENT}:REFUND_CREDIT_NOTE`,
      // MUTATION: an older note may record a refund only it knows of, which the completion's own total leaves out.
      `decide the total of ${PAYMENT} with ${NOTE_ID}`,
      "record who undid link-own",
      `key ${TASK} -> bank-refund-void:${PAYMENT}:${NOTE_ID}#undone:${TASK}`,
    ]);
    // The live reading, stamped with Xero's own timestamp, naming the follow-up that put the $120.00 back.
    expect(h.upserts[0]).toMatchObject({ active: true, metadata: { status: "AUTHORISED", total: 120, amountCents: 12_000, handBackTaskId: TASK } });
    // No fresh note is queued: the refund has its note again.
    expect(h.calls).not.toContain("queue a fresh note");
  });

  it("names no follow-up on the note when the follow-up put back only part of it (a pick of a shared note)", async () => {
    const { tx } = fakeTx();
    await undo(tx, { route: route({ refundCents: 5_000 }) });
    expect(h.upserts[0].metadata).toMatchObject({ amountCents: 12_000, handBackTaskId: null });
  });

  it("MUTATION: leaves the note retired while another follow-up of it is still open, frees this one's key and lets its refund be picked again", async () => {
    // Dropping `stillOpen` fails this test: the first pick's close would take back a note whose other refund is still out.
    // Dropping the reopening fails it too: an undo that stopped here would leave this refund counted with no note, and no way to ask about it.
    h.followUps = [{ id: TASK }, { id: "task-2" }];
    const { tx } = fakeTx();
    await undo(tx, { task: task(`bank-refund-void:${PAYMENT}:${NOTE_ID}:line-1`) });
    expect(h.calls).toEqual([
      `replaced? link-own for 12000 closing ${TASK}`,
      "reopen link-own for picks",
      // Built on the note's key even for a pick, so it no longer matches the picks' prefix.
      `key ${TASK} -> bank-refund-void:${PAYMENT}:${NOTE_ID}#undone:${TASK}`,
    ]);
    expect(h.upserts).toEqual([]);
  });

  it("restores with it the note's other retired links no other payment holds, once its own is written", async () => {
    h.links = [
      link(),
      link({ id: "link-request", role: "REFUND_REQUEST_CREDIT_NOTE" }),
      link({ id: "link-change", localModel: "BookingModification", localId: "mod-1", role: "MODIFICATION_CREDIT_NOTE" }),
      // Another payment's link is that payment's own undo; a row a later reading overtook is no retirement to undo.
      link({ id: "link-other-payment", localId: "pay-2" }),
      link({ id: "link-voided-since", role: "REFUND_REQUEST_CREDIT_NOTE", localId: PAYMENT, metadata: retiredMetadata("VOIDED") }),
    ];
    const { tx } = fakeTx();
    await undo(tx);
    expect(h.calls).toEqual([
      `replaced? link-own for 12000 closing ${TASK}`,
      "claim link-own",
      `write ${PAYMENT}:REFUND_CREDIT_NOTE`,
      "restore link-request, link-change for 12000 closing task-1",
      // Decided last, once every link of the note counts again.
      `decide the total of ${PAYMENT} with ${NOTE_ID}`,
      "record who undid link-own, link-request, link-change",
      `key ${TASK} -> bank-refund-void:${PAYMENT}:${NOTE_ID}#undone:${TASK}`,
    ]);
  });
});

describe("what the close refuses, writing nothing (#5678)", () => {
  const expectNothingWritten = (update: ReturnType<typeof fakeTx>["update"]) => {
    expect(h.calls.filter((call) => !call.startsWith("replaced? "))).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  };

  it.each([
    ["no route", null],
    ["a route that is not the payment's own records", route({ kind: "stripe-refund" })],
    ["no payment", route({ paymentId: null })],
    ["nothing put back", route({ refundCents: 0 })],
  ])("MUTATION: refuses with %s, so the note never returns without its refund", async (_name, given) => {
    const { tx, update } = fakeTx();
    expect(await refusal(undo(tx, { route: given as never }))).toEqual({
      message: "This refund cannot be put back on the payment's records, so its credit note's retirement was not undone. Nothing was changed.", status: 409,
    });
    expect(h.calls).toEqual([]);
    expect(update).not.toHaveBeenCalled();
  });

  it("MUTATION: refuses a note whose retirement no longer stands under the locks (a second undo won, or Xero's void overtook it)", async () => {
    const { tx, update } = fakeTx();
    h.links = [link({ active: true, metadata: { status: "AUTHORISED", total: 120 } })];
    expect(await refusal(undo(tx))).toMatchObject({ status: 409, message: expect.stringContaining("CN-0456") });
    expectNothingWritten(update);
    h.links = [link({ metadata: retiredMetadata("VOIDED") })];
    expect((await refusal(undo(tx))).status).toBe(409);
    expectNothingWritten(update);
    // No link of this payment's for the note at all.
    h.links = [link({ localId: "pay-2" })];
    expect((await refusal(undo(tx))).status).toBe(409);
    expectNothingWritten(update);
  });

  it("MUTATION: refuses a note replaced since it was retired, before claiming anything", async () => {
    const { tx, update } = fakeTx();
    h.replaced = () => { throw new ManualBookingPaymentError("Credit note CN-0456 was replaced by a new note, so its retirement cannot be undone. Nothing was changed.", 409); };
    expect(await refusal(undo(tx))).toEqual({ message: "Credit note CN-0456 was replaced by a new note, so its retirement cannot be undone. Nothing was changed.", status: 409 });
    expectNothingWritten(update);
  });

  it("refuses when Xero voided the note while the undo ran: the link funnel kept the void", async () => {
    const { tx, update } = fakeTx();
    h.written = { active: false, metadata: { status: "VOIDED", total: 120 } };
    expect(await refusal(undo(tx))).toEqual({ message: "Credit note CN-0456 was voided in Xero while its retirement was being undone, so nothing was changed.", status: 409 });
    expect(update).not.toHaveBeenCalled();
  });

  it("refuses when a newer reading of the note was stored while the undo ran", async () => {
    const { tx, update } = fakeTx();
    h.written = { active: true, metadata: { status: "AUTHORISED", total: 90, providerUpdatedAt: "2026-07-05T00:00:00.000Z" } };
    expect(await refusal(undo(tx))).toEqual({ message: "Credit note CN-0456 changed while its retirement was being undone, so nothing was changed. Refresh the page and try again.", status: 409 });
    expect(update).not.toHaveBeenCalled();
  });

  it("an answer is still required of a follow-up, and an undo is refused on a task that asked none", async () => {
    const { tx } = fakeTx();
    const ordinary = { ...task(), occurrenceKey: "hand-back:pay-1" };
    expect((await refusal(undo(tx, { task: ordinary }))).status).toBe(400);
    expect(h.calls).toEqual([]);
  });
});
