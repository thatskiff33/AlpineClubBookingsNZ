import { beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertCooldownFake } from "./helpers/alert-cooldown-fake";

/**
 * ALP-1408 (`INV-PAY-194`): a change to a cancelled booking's credit is told
 * when its alert was sent, never because it was recorded. The real claim, owed
 * row and sweep over an in-memory `AlertCooldown`; only the email is a double.
 */
const db = vi.hoisted(() => ({ fake: null as unknown as AlertCooldownFake }));
vi.mock("@/lib/prisma", async () => {
  const { createAlertCooldownFake } = await import("./helpers/alert-cooldown-fake");
  db.fake = createAlertCooldownFake();
  return { prisma: { alertCooldown: db.fake.delegate } };
});
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const send = vi.hoisted(() => vi.fn());
vi.mock("@/lib/email", () => ({ sendAdminXeroSyncErrorAlert: send }));

import { sweepOnceEverAlerts } from "@/lib/admin-alert-once-sweep";
import { UNMUTEABLE_ALERT_SENT } from "@/lib/email/admin-alert-send-result";
import { creditPositionWasTold, listBookingsWithUntoldCreditChange, oweCancelledCreditChange, sendCancelledCreditChange } from "@/lib/xero-cancelled-credit-told";

const NOBODY = { ...UNMUTEABLE_ALERT_SENT, recipients: 0, sent: 0 };
const DAY = 86_400_000;
const now = () => new Date();

/** Xero's allocation moved from `beforeCents` to `allocatedCents`; the change is recorded, and sent unless it is `lost`. */
async function change(beforeCents: number, allocatedCents: number, { bookingId = "b1", appliedCents = 5_000, lost = false } = {}) {
  const owed = await oweCancelledCreditChange(db.fake.store, { bookingId, appliedCents, beforeCents, allocatedCents, creditNoteId: "cn-1", errorMessage: `${beforeCents} to ${allocatedCents}` });
  if (!lost) await sendCancelledCreditChange(owed);
}
const told = (allocatedCents: number, { bookingId = "b1", appliedCents = 5_000 } = {}) => creditPositionWasTold(db.fake.store, bookingId, { appliedCents, allocatedCents }, now());
const untold = () => listBookingsWithUntoldCreditChange(db.fake.store, now());

beforeEach(() => {
  db.fake.reset();
  send.mockReset();
  send.mockResolvedValue(UNMUTEABLE_ALERT_SENT);
});

describe("what officers were told of a cancelled booking's credit in Xero", () => {
  it("the alert is owed as the change is recorded, before anything is sent, and the sweep sends it once", async () => {
    await change(5_000, 0, { lost: true });
    expect(send).not.toHaveBeenCalled();
    expect(await told(0)).toBe(false);
    expect(await untold()).toEqual(["b1"]);
    await sweepOnceEverAlerts(now());
    await sweepOnceEverAlerts(now());
    expect(send.mock.calls).toEqual([[expect.objectContaining({ errorType: "applied-credit-restored-booking-allocation-change", operation: "inbound-applied-credit-repair:cn-1", errorMessage: "5000 to 0", timestamp: expect.any(Date) })]]);
    expect(await told(0)).toBe(true);
    expect(await untold()).toEqual([]);
  });

  it("is told only at the exact position, of that booking, with that much credit applied", async () => {
    await change(5_000, 0);
    expect(await told(0)).toBe(true);
    expect(await told(1_000)).toBe(false);
    expect(await told(0, { appliedCents: 8_000 })).toBe(false);
    expect(await told(0, { bookingId: "b" })).toBe(false);
  });

  it("nobody could receive it: untold, and still untold once the sweep has given it up and the record is years old", async () => {
    send.mockResolvedValue(NOBODY);
    await change(5_000, 0);
    expect(await told(0)).toBe(false);
    expect(await sweepOnceEverAlerts(new Date(Date.now() + 8 * DAY))).toMatchObject({ dropped: 1 });
    expect(await told(0)).toBe(false);
    expect(await untold()).toEqual(["b1"]);
  });

  it("a told record outlives every sweep", async () => {
    await change(5_000, 0);
    await sweepOnceEverAlerts(new Date(Date.now() + 3_000 * DAY));
    expect(await creditPositionWasTold(db.fake.store, "b1", { appliedCents: 5_000, allocatedCents: 0 }, new Date(Date.now() + 3_000 * DAY))).toBe(true);
  });

  it("a told 30 dollars does not hide a 20 nobody was told of: neither equal to the applied credit before, nor marked", async () => {
    await change(3_000, 0);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await told(0)).toBe(false);
    // The change before it was not the whole difference, so the next is not either.
    await change(0, 6_000);
    expect(await told(6_000)).toBe(false);
  });

  it("a second change from a marked position is told only once both alerts were", async () => {
    await change(5_000, 3_000, { lost: true });
    await change(3_000, 0);
    expect(await told(0)).toBe(false);
    await sweepOnceEverAlerts(now());
    expect(await told(0)).toBe(true);
  });

  it("the same removal made twice: the first alert does not answer for the second, and a change before Xero agreed again does not count against it", async () => {
    await change(5_000, 0);
    await change(5_000, 0, { lost: true });
    expect(await told(0)).toBe(false);
    db.fake.reset();
    send.mockResolvedValueOnce(NOBODY);
    await change(5_000, 0);
    await change(5_000, 0);
    expect(await told(0)).toBe(true);
  });

  it("orders ten and more changes of one booking by number, and skips a key it did not write", async () => {
    for (let time = 0; time < 11; time += 1) await change(5_000, 0);
    await change(0, 1_000, { lost: true });
    db.fake.rows.set("cancelled-booking-credit-record:b1:x", { key: "cancelled-booking-credit-record:b1:x", lastAlertedAt: now(), awaitingSendSince: null, replayAlert: null });
    expect(await told(0)).toBe(false);
    expect(await untold()).toEqual(["b1"]);
  });
});
