import { beforeEach, describe, expect, it, vi } from "vitest";

// #5466 (money coverage): the recount the Stripe refund-note link repair runs after its commit for the edit notes of a
// repaired payment's booking (`recountEditNotesOfBookingAfterCommit`), and the shared recount under it. The real-database
// proof is in `xero-shared-note-counted-once.realdb.test.ts`; this pins which notes it recounts, in what order, and what it
// returns, against a store holding the booking's edits and links.

type Link = { localModel: string; localId: string; xeroObjectType: string; xeroObjectId: string; role: string; active: boolean };

const state = vi.hoisted(() => ({
  edits: [] as Array<{ id: string; bookingId: string }>,
  links: [] as Link[],
  linkReadFails: false,
}));
const mocks = vi.hoisted(() => ({ repair: vi.fn(), reached: vi.fn() }));

/** The reads the recount makes: a booking's edits, and edit-note links by their anchors or by note. */
vi.mock("@/lib/prisma", () => {
  const anchoredBy = (where: { OR?: Array<{ localModel: string; localId: { in: string[] } }> }) => (link: Link) =>
    (where.OR ?? []).some((branch) => branch.localModel === link.localModel && branch.localId.in.includes(link.localId));
  return {
    prisma: {
      bookingModification: {
        findMany: vi.fn(async ({ where }: { where: { bookingId: { in: string[] } } }) => state.edits.filter((edit) => where.bookingId.in.includes(edit.bookingId))),
      },
      xeroObjectLink: {
        findMany: vi.fn(async ({ where }: { where: { role: string; active: boolean; OR: Array<{ localModel: string; localId: { in: string[] } }> } }) => {
          if (state.linkReadFails) throw new Error("database unavailable");
          return state.links.filter((link) => link.xeroObjectType === "CREDIT_NOTE" && link.role === where.role && link.active === where.active && anchoredBy(where)(link));
        }),
        count: vi.fn(async ({ where }: { where: { xeroObjectId: string; role: string; active: boolean } }) =>
          state.links.filter((link) => link.xeroObjectId === where.xeroObjectId && link.role === where.role && link.active === where.active).length,
        ),
      },
    },
  };
});
vi.mock("@/lib/logger", () => ({ default: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("@/lib/xero-inbound/credit-note-repairs", () => ({ repairRefundedPaymentBusinessState: mocks.repair }));
vi.mock("@/lib/xero-inbound/shared-note-owner", async (importOriginal) => ({
  ...((await importOriginal()) as object),
  readPaymentsReachedByNotes: mocks.reached,
}));

import { recountEditNotesOfBookingAfterCommit, recountPaymentsSharingNote } from "@/lib/xero-inbound/shared-note-recount";

const editNote = (localModel: "Booking" | "BookingModification", localId: string, noteId: string, active = true): Link => ({
  localModel, localId, xeroObjectType: "CREDIT_NOTE", xeroObjectId: noteId, role: "MODIFICATION_CREDIT_NOTE", active,
});

/** The payments each note reaches: its anchor A, and the payment its allocated invoice names. */
const REACHED: Record<string, { anchorPaymentIds: string[]; directPaymentIds: string[]; recipientPaymentIds: string[] }> = {
  "cn-a1": { anchorPaymentIds: ["pay-a"], directPaymentIds: [], recipientPaymentIds: ["pay-b"] },
  "cn-a2": { anchorPaymentIds: ["pay-a"], directPaymentIds: ["pay-a"], recipientPaymentIds: ["pay-c"] },
  "cn-a3": { anchorPaymentIds: ["pay-a"], directPaymentIds: [], recipientPaymentIds: [] },
};

describe("recountEditNotesOfBookingAfterCommit (#5466)", () => {
  /** What each recount decided: the payments it was handed, in call order. */
  let recounted: string[][];

  beforeEach(() => {
    vi.clearAllMocks();
    recounted = [];
    state.linkReadFails = false;
    // Booking A has two edits; booking B one. A's notes: one on each edit, one on the booking, and one turned off.
    state.edits = [{ id: "edit-a2", bookingId: "booking-a" }, { id: "edit-a1", bookingId: "booking-a" }, { id: "edit-b", bookingId: "booking-b" }];
    state.links = [
      editNote("BookingModification", "edit-a2", "cn-a2"),
      editNote("Booking", "booking-a", "cn-a3"),
      editNote("BookingModification", "edit-a1", "cn-a1"),
      editNote("BookingModification", "edit-a1", "cn-a-off", false),
      editNote("BookingModification", "edit-b", "cn-b"),
    ];
    mocks.reached.mockImplementation(async ([noteId]: string[]) => REACHED[noteId]);
    mocks.repair.mockImplementation(async (input: { directPaymentIds: string[] }) => {
      recounted.push(input.directPaymentIds);
      return { matchedPayments: input.directPaymentIds.length, updatedPayments: 0 };
    });
  });

  it("MUTATION: recounts every payment each live edit note of the booking reaches, one note at a time, in note order, and never another booking's", async () => {
    await expect(recountEditNotesOfBookingAfterCommit("booking-a", "stripe-refund-note-link-repair")).resolves.toEqual([]);
    // cn-a1, cn-a2, cn-a3 (sorted), each with its anchor and recipients once; cn-b and the turned-off cn-a-off never.
    expect(recounted).toEqual([["pay-a", "pay-b"], ["pay-a", "pay-c"], ["pay-a"]]);
    // Each is the recount with no note being synced, so every note counts from its links.
    for (const [input] of mocks.repair.mock.calls) expect(input).toMatchObject({ creditNoteId: null, modificationRefundAmountsByPaymentId: new Map() });
  });

  it("returns each note whose recount lost its claim twice, and still recounts the rest", async () => {
    mocks.repair.mockImplementation(async (input: { directPaymentIds: string[] }) => {
      recounted.push(input.directPaymentIds);
      return input.directPaymentIds.includes("pay-c")
        ? { matchedPayments: 2, updatedPayments: 0, unsettledPaymentIds: ["pay-c"] }
        : { matchedPayments: input.directPaymentIds.length, updatedPayments: 1 };
    });
    await expect(recountEditNotesOfBookingAfterCommit("booking-a", "stripe-refund-note-link-repair")).resolves.toEqual([
      { creditNoteId: "cn-a2", reason: "the recount of payments pay-c lost its claim twice to a concurrent writer" },
    ]);
    expect(recounted).toHaveLength(3);
  });

  it("returns a recount that threw as a problem, and goes on to the next note", async () => {
    mocks.repair.mockImplementation(async (input: { directPaymentIds: string[] }) => {
      recounted.push(input.directPaymentIds);
      if (input.directPaymentIds.includes("pay-b")) throw new Error("connection reset");
      return { matchedPayments: 1, updatedPayments: 0 };
    });
    await expect(recountEditNotesOfBookingAfterCommit("booking-a", "stripe-refund-note-link-repair")).resolves.toEqual([
      { creditNoteId: "cn-a1", reason: "the recount failed: connection reset" },
    ]);
    expect(recounted).toHaveLength(3);
  });

  it("a booking with no edit note recounts nothing", async () => {
    await expect(recountEditNotesOfBookingAfterCommit("booking-none", "stripe-refund-note-link-repair")).resolves.toEqual([]);
    expect(mocks.repair).not.toHaveBeenCalled();
  });

  it("a failed read of the booking's notes is returned, never thrown", async () => {
    state.linkReadFails = true;
    await expect(recountEditNotesOfBookingAfterCommit("booking-a", "stripe-refund-note-link-repair")).resolves.toEqual([
      { creditNoteId: "unknown", reason: "booking booking-a's edit notes could not be read: database unavailable" },
    ]);
    expect(mocks.repair).not.toHaveBeenCalled();
  });
});

describe("recountPaymentsSharingNote (#5466)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.links = [editNote("BookingModification", "edit-a1", "cn-a1")];
    mocks.reached.mockImplementation(async ([noteId]: string[]) => REACHED[noteId]);
    mocks.repair.mockResolvedValue({ matchedPayments: 2, updatedPayments: 1 });
  });

  it("skips the payments its caller recounts itself", async () => {
    await expect(recountPaymentsSharingNote("cn-a1", { alreadyRecounted: ["pay-a"] })).resolves.toEqual({ recountedPaymentIds: ["pay-b"], unsettledPaymentIds: [] });
  });

  it("a note no edit anchors recounts nothing", async () => {
    await expect(recountPaymentsSharingNote("cn-unanchored")).resolves.toEqual({ recountedPaymentIds: [], unsettledPaymentIds: [] });
    expect(mocks.repair).not.toHaveBeenCalled();
  });
});
