/**
 * The officers' alert for a card refund Stripe did not make at once after a full
 * lodge cancelled the booking (#740): whom it names, what it says went wrong,
 * and that a failed alert never reaches the settle that raised it.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ send: vi.fn(), error: vi.fn() }));
vi.mock("@/lib/email", () => ({ sendAdminPaymentFailureAlert: mocks.send }));
vi.mock("@/lib/logger", () => ({ default: { error: mocks.error } }));

import { alertRefundFailure } from "@/lib/capacity-race-refund-failure-alert";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const DATES = { checkIn: new Date("2026-09-01"), checkOut: new Date("2026-09-04") };
const MEMBER = { id: "bk", ...DATES, member: { firstName: "Sam", lastName: "Member", email: "sam@example.org" }, organisation: null };
const raise = (error: unknown, booking: Parameters<typeof alertRefundFailure>[0]["booking"] = MEMBER) =>
  alertRefundFailure({ booking, paymentIntentId: "pi_1", amountCents: 30_000, error, format: CLUB_FORMAT_TEST });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.send.mockResolvedValue({});
});

describe("alertRefundFailure", () => {
  it.each([
    ["an error", new Error("Stripe is down")],
    ["a message already worked out", "Stripe is down"],
  ])("names the member, the charge and the cause, from %s", async (_name, error) => {
    await raise(error);
    expect(mocks.send.mock.calls).toEqual([[
      { memberName: "Sam Member", ...DATES, amountCents: 30_000, paymentIntentId: "pi_1", errorMessage: "Payment succeeded but final capacity claim failed and automatic refund failed: Stripe is down" },
      CLUB_FORMAT_TEST,
    ]]);
  });

  it("names the organisation that owns the booking", async () => {
    await raise("refused", { ...MEMBER, member: null, organisation: { name: "School", email: "school@example.org" } });
    expect((mocks.send.mock.calls[0]![0] as { memberName: string }).memberName.trim()).toBe("School");
  });

  it("returns only once the alert has gone: the notices a sweep recovers wait for it", async () => {
    let sent!: () => void;
    mocks.send.mockReturnValue(new Promise<void>((resolve) => { sent = resolve; }));
    let returned = false;
    const raised = raise("refused").then(() => { returned = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(returned).toBe(false);
    sent();
    await raised;
    expect(returned).toBe(true);
  });

  it("logs an alert that could not be sent, and still returns", async () => {
    const down = new Error("mail is down");
    mocks.send.mockRejectedValue(down);
    await expect(raise("refused")).resolves.toBeUndefined();
    expect(mocks.error).toHaveBeenCalledExactlyOnceWith({ err: down, bookingId: "bk", paymentIntentId: "pi_1" }, "Failed to alert admins about capacity refund failure");
  });
});
