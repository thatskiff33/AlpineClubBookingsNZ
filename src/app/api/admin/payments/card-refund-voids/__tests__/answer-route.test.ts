import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): an officer's answer
 * about a voided card refund note. `finance:edit` and a fresh confirmation;
 * one of three answers, each with only its own fields and the amount the
 * screen showed; the service's refusals keep their status and sentence.
 *
 * MUTATION PROOF. Drop `requireRecentAuth` and the confirmation test fails;
 * ask for `finance:view` and the gate test fails; make `reason` optional or
 * loosen `.strict()` and the bodies' tests fail; drop the lock-busy branch and
 * its row fails with a 500.
 */
const mocks = vi.hoisted(() => ({ requireAdmin: vi.fn(), requireRecentAuth: vi.fn(), answer: vi.fn(), revalidate: vi.fn() }));

vi.mock("@/lib/require-recent-auth", () => ({ requireRecentAuth: mocks.requireRecentAuth }));
vi.mock("@/lib/session-guards", () => ({ requireAdmin: mocks.requireAdmin }));
vi.mock("next/cache", () => ({ revalidatePath: mocks.revalidate }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/logger", () => ({ default: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: async () => ({ currency: "NZD" }) }));
vi.mock("@/lib/card-refund-void-answer", () => ({ answerVoidedCardRefundNote: mocks.answer }));

import { POST } from "../[id]/answer/route";
import { BankRefundVoidAnswerRefusal } from "@/lib/bank-refund-void-follow-up";

const params = Promise.resolve({ id: "link-1" });
const send = (body: unknown) =>
  POST(new Request("http://localhost/api/admin/payments/card-refund-voids/link-1/answer", { method: "POST", body: JSON.stringify(body) }) as never, { params });
const FRESH = { answer: "fresh-note", expectedHeldCents: 5_000 };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.requireAdmin.mockResolvedValue({ ok: true, session: { user: { id: "officer-1" } } });
  mocks.requireRecentAuth.mockResolvedValue({ ok: true });
  mocks.answer.mockResolvedValue({ paymentId: "pay-1", bookingId: "booking-1" });
});

describe("POST /api/admin/payments/card-refund-voids/[id]/answer (#6010)", () => {
  it("is gated finance:edit", async () => {
    mocks.requireAdmin.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) });
    expect((await send(FRESH)).status).toBe(403);
    expect(mocks.requireAdmin).toHaveBeenCalledWith({ permission: { area: "finance", level: "edit" } });
    expect(mocks.answer).not.toHaveBeenCalled();
  });

  it("asks the officer to confirm it is them first", async () => {
    mocks.requireRecentAuth.mockResolvedValue({ ok: false, response: new Response(null, { status: 403 }) });
    expect((await send(FRESH)).status).toBe(403);
    expect(mocks.answer).not.toHaveBeenCalled();
  });

  it.each([
    [FRESH, {}],
    [{ answer: "recorded-in-xero", expectedHeldCents: 5_000, creditNoteNumber: "CN-0500" }, { format: { currency: "NZD" } }],
    [{ answer: "none-needed", expectedHeldCents: 5_000, reason: " Invoice voided too " }, { reason: "Invoice voided too" }],
  ])("records %j for the officer who sent it, and refreshes both pages", async (body, read) => {
    expect((await send(body)).status).toBe(200);
    expect(mocks.answer).toHaveBeenCalledWith({ ...body, ...read, linkId: "link-1", actingMemberId: "officer-1" });
    expect(mocks.revalidate).toHaveBeenCalledTimes(2);
  });

  it.each([
    [{}],
    [{ expectedHeldCents: 5_000 }],
    [{ answer: "spare", expectedHeldCents: 5_000 }],
    [{ answer: "fresh-note" }],
    [{ answer: "fresh-note", expectedHeldCents: 0 }],
    [{ answer: "fresh-note", expectedHeldCents: 50.5 }],
    [{ ...FRESH, reason: "not asked for" }],
    [{ answer: "recorded-in-xero", expectedHeldCents: 5_000 }],
    [{ answer: "recorded-in-xero", expectedHeldCents: 5_000, creditNoteNumber: " " }],
    [{ answer: "none-needed", expectedHeldCents: 5_000 }],
    [{ answer: "none-needed", expectedHeldCents: 5_000, reason: "   " }],
  ])("refuses %j and records nothing", async (body) => {
    const response = await send(body);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { error: string }).error).toContain("Choose an answer.");
    expect(mocks.answer).not.toHaveBeenCalled();
  });

  it.each([
    ["already answered", new BankRefundVoidAnswerRefusal("This credit note has already been answered.", 409), 409, "This credit note has already been answered."],
    ["no such note", new BankRefundVoidAnswerRefusal("That note is gone.", 404), 404, "That note is gone."],
    ["a row the payment's own writers hold", Object.assign(new Error("lock"), { code: "55P03" }), 409, "This payment is being updated right now. Try again in a minute."],
    ["a fault nobody expected", new Error("secret detail"), 500, "Could not record the answer."],
  ])("%s", async (_name, thrown, status, sentence) => {
    mocks.answer.mockRejectedValueOnce(thrown);
    const response = await send(FRESH);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: sentence });
    expect(mocks.revalidate).not.toHaveBeenCalled();
  });
});
