import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AlertCooldownFake } from "./helpers/alert-cooldown-fake";

const db = vi.hoisted(() => ({ fake: null as unknown as AlertCooldownFake }));
vi.mock("@/lib/prisma", async () => {
  const { createAlertCooldownFake } = await import("./helpers/alert-cooldown-fake");
  db.fake = createAlertCooldownFake();
  return { prisma: { alertCooldown: db.fake.delegate } };
});
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock("@/lib/logger", () => ({ default: logger }));
const senders = vi.hoisted(() => ({ xero: vi.fn(), payment: vi.fn(), format: vi.fn(), complaint: vi.fn(), matched: vi.fn() }));
vi.mock("@/lib/email/admin-alerts-dashboard-refund-matched", () => ({ sendAdminDashboardRefundMatchedAlert: senders.matched }));
vi.mock("@/lib/email/admin-alerts-email-complaint", () => ({ sendAdminEmailComplaintAlert: senders.complaint }));
vi.mock("@/lib/email", () => ({ sendAdminXeroSyncErrorAlert: senders.xero }));
vi.mock("@/lib/payment-recovery-alert", () => ({
  alertPaymentRecoveryOfficers: senders.payment,
  NOBODY_ALERTED: { deliveryAllowed: true, recipients: 0, sent: 0, queuedForRetry: 0, notDelivered: 0 },
}));
vi.mock("@/lib/club-format-server", () => ({ clubFormatValues: senders.format }));

import {
  ALERT_WITHDRAWN,
  onceEverOwedKey,
  parseStoredReplayableAlert,
  ReplayableAlertNotStoredError,
  sendReplayableAdminAlertOnceEver,
  type ReplayableAdminAlert,
} from "@/lib/admin-alert-once-replayable";
import { sweepOnceEverAlerts } from "@/lib/admin-alert-once-sweep";
import { oweDashboardRefundMatchedAlerts, sendDashboardRefundMatchedAlerts } from "@/lib/dashboard-refund-match-alert";
import { UNMUTEABLE_ALERT_SENT } from "@/lib/email/admin-alert-send-result";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

/**
 * #5255 (`INV-INT-042`): a raised-once alert is stored for the sweep before it
 * is sent, and settled once its claim is kept. A failure to store it never
 * costs the send itself; an alert already sent or deferred is left alone.
 */
const KEY = "capacity-race-refund-shortfall:b1";
const OWED = onceEverOwedKey(KEY);
const PAYMENT: ReplayableAdminAlert = { kind: "payment-recovery", bookingId: "b1", amountCents: 2000, paymentIntentId: "pi_1", errorMessage: "Refund $20.00 by hand" };
const raise = (format = CLUB_FORMAT_TEST) =>
  sendReplayableAdminAlertOnceEver({ key: KEY, label: "shortfall alert", context: { bookingId: "b1" }, alert: PAYMENT, format });

beforeEach(() => {
  vi.clearAllMocks();
  db.fake.reset();
  // This file's own spool directory (`vitest.setup.ts`), emptied per test.
  rmSync(process.env.ADMIN_ALERT_SPOOL_DIR!, { recursive: true, force: true });
  senders.payment.mockResolvedValue(UNMUTEABLE_ALERT_SENT);
  senders.format.mockResolvedValue(CLUB_FORMAT_TEST);
});

describe("sendReplayableAdminAlertOnceEver", () => {
  it("stores the alert, sends it once with the caller's format, and settles the stored copy", async () => {
    let storedWhenSent: unknown;
    senders.payment.mockImplementationOnce(async () => {
      storedWhenSent = db.fake.rows.get(OWED)?.replayAlert;
      return UNMUTEABLE_ALERT_SENT;
    });

    await expect(raise()).resolves.toBe(true);
    expect(storedWhenSent, "stored before the send").toEqual({ label: "shortfall alert", alert: PAYMENT });
    expect(senders.payment).toHaveBeenCalledWith(
      { bookingId: "b1", amountCents: 2000, paymentIntentId: "pi_1", errorMessage: "Refund $20.00 by hand" },
      CLUB_FORMAT_TEST,
    );
    expect(senders.format, "the caller's format, not a second read").not.toHaveBeenCalled();
    expect(db.fake.rows.has(OWED)).toBe(false);

    await expect(raise(), "a repeat").resolves.toBe(false);
    expect(senders.payment).toHaveBeenCalledTimes(1);
    expect(db.fake.rows.has(OWED), "nothing stored for an alert already sent").toBe(false);
  });

  it("leaves the stored copy for the sweep when the send throws, and the sweep sends it once", async () => {
    senders.payment.mockRejectedValueOnce(new Error("mail down"));

    await expect(raise()).resolves.toBe(false);
    expect(db.fake.rows.has(OWED)).toBe(true);
    expect(db.fake.rows.has(KEY), "the claim was given back").toBe(false);

    await sweepOnceEverAlerts(new Date(Date.now() + 60_000));
    await sweepOnceEverAlerts(new Date(Date.now() + 120_000));
    expect(senders.payment).toHaveBeenCalledTimes(2);
    expect(db.fake.rows.has(OWED)).toBe(false);
  });

  it("stores nothing and sends nothing while the claim is deferred for the day", async () => {
    senders.payment.mockResolvedValueOnce({ ...UNMUTEABLE_ALERT_SENT, recipients: 0, sent: 0 });
    await raise();
    expect(db.fake.rows.has(OWED), "kept for the sweep after nobody received it").toBe(true);
    db.fake.rows.delete(OWED);

    await expect(raise()).resolves.toBe(false);
    expect(senders.payment).toHaveBeenCalledTimes(1);
    expect(db.fake.rows.has(OWED)).toBe(false);
  });

  it("still sends the alert, once, when the stored copy cannot be written", async () => {
    db.fake.intercept("create", async () => {
      throw new Error("connection lost");
    });

    await expect(raise()).resolves.toBe(true);
    expect(senders.payment).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ bookingId: "b1" }), expect.stringContaining("Failed to store the shortfall alert"));
  });

  // #5297 (`INV-INT-046`): an alert raised while the database refuses every
  // read and write is kept on disk, and sent once, by the sweep, when it answers.
  it("keeps the alert on disk while every database call fails, and the sweep sends it once when the database answers", async () => {
    const outage = (["create", "updateMany", "deleteMany", "findMany", "findUnique"] as const).map((op) =>
      vi.spyOn(db.fake.delegate, op).mockRejectedValue(new Error("Can't reach database server")),
    );
    await expect(raise()).resolves.toBe(false);
    expect(senders.payment, "no claim, so no send").not.toHaveBeenCalled();
    expect(db.fake.rows.size).toBe(0);
    expect(readdirSync(process.env.ADMIN_ALERT_SPOOL_DIR!)).toHaveLength(1);
    await expect(sweepOnceEverAlerts(new Date(Date.now() + 60_000)), "still down").resolves.toMatchObject({ spooled: 0, resent: 0 });

    for (const spy of outage) spy.mockRestore();
    await expect(sweepOnceEverAlerts(new Date(Date.now() + 120_000))).resolves.toMatchObject({ spooled: 1, resent: 1, failed: 0 });
    await sweepOnceEverAlerts(new Date(Date.now() + 180_000));
    await expect(raise(), "the caller raising it again").resolves.toBe(false);
    expect(senders.payment).toHaveBeenCalledTimes(1);
    expect(readdirSync(process.env.ADMIN_ALERT_SPOOL_DIR!)).toEqual([]);
    expect(db.fake.rows.has(OWED)).toBe(false);
  });

  it("sends once when only the stored copy's write failed, and the sweep settles the file it left without a second send", async () => {
    db.fake.intercept("create", async () => {
      throw new Error("connection lost");
    });
    await expect(raise()).resolves.toBe(true);
    expect(readdirSync(process.env.ADMIN_ALERT_SPOOL_DIR!)).toHaveLength(1);

    await expect(sweepOnceEverAlerts(new Date(Date.now() + 60_000))).resolves.toMatchObject({ spooled: 1, settled: 1, resent: 0 });
    expect(senders.payment).toHaveBeenCalledTimes(1);
    expect(db.fake.rows.has(OWED)).toBe(false);
  });

  it("still sends when the claim state cannot be read first", async () => {
    db.fake.intercept("findUnique", async () => {
      throw new Error("connection lost");
    });
    await expect(raise()).resolves.toBe(true);
    expect(senders.payment).toHaveBeenCalledTimes(1);
  });
});

describe("parseStoredReplayableAlert", () => {
  it("reads both alert kinds back, and refuses anything else", () => {
    const xero = { kind: "xero-sync-error", errorType: "X", operation: "op", errorMessage: "m", timestamp: "2026-07-01T00:00:00.000Z" };
    expect(parseStoredReplayableAlert({ label: "l", alert: PAYMENT })).toEqual({ label: "l", alert: PAYMENT });
    expect(parseStoredReplayableAlert({ label: "l", alert: xero })).toEqual({ label: "l", alert: xero });
    for (const broken of [
      null,
      [],
      { alert: PAYMENT },
      { label: "l", alert: { ...PAYMENT, amountCents: 1.5 } },
      { label: "l", alert: { ...PAYMENT, operationId: 7 } },
      { label: "l", alert: { ...xero, timestamp: undefined } },
      { label: "l", alert: { kind: "other" } },
    ]) {
      expect(parseStoredReplayableAlert(broken as never)).toBeNull();
    }
  });
});

describe("the stored email complaint alert (#5469)", () => {
  const COMPLAINT: ReplayableAdminAlert = { kind: "email-complaint", suppressionId: "sup-1", complaintType: "abuse", complainedEmailLogId: null };
  const COMPLAINT_KEY = "email-complaint:sup-1:fb-1";

  it("MUTATION: reads back with ids only, and refuses one without its suppression row", () => {
    expect(parseStoredReplayableAlert({ label: "l", alert: COMPLAINT })).toEqual({ label: "l", alert: COMPLAINT });
    expect(parseStoredReplayableAlert({ label: "l", alert: { ...COMPLAINT, complainedEmailLogId: "log-1" } })).not.toBeNull();
    const raised = { ...COMPLAINT, liftCount: 0 }; // #5568
    expect(parseStoredReplayableAlert({ label: "l", alert: raised })).toEqual({ label: "l", alert: raised });
    for (const broken of [
      { ...COMPLAINT, suppressionId: undefined },
      { ...COMPLAINT, complaintType: 3 },
      { ...COMPLAINT, complainedEmailLogId: 7 },
      { ...COMPLAINT, liftCount: "1" },
      { ...COMPLAINT, liftCount: 0.5 },
    ]) {
      expect(parseStoredReplayableAlert({ label: "l", alert: broken } as never)).toBeNull();
    }
  });

  it("MUTATION: a complaint alert whose send threw is re-sent by the sweep, once, through its own sender", async () => {
    senders.complaint.mockRejectedValueOnce(new Error("transport down")).mockResolvedValue(UNMUTEABLE_ALERT_SENT);

    await expect(
      sendReplayableAdminAlertOnceEver({ key: COMPLAINT_KEY, label: "email complaint alert", context: {}, alert: COMPLAINT }),
    ).resolves.toBe(false);
    await sweepOnceEverAlerts(new Date(Date.now() + 60_000));
    await sweepOnceEverAlerts(new Date(Date.now() + 120_000));

    expect(senders.complaint).toHaveBeenCalledTimes(2);
    expect(senders.complaint).toHaveBeenLastCalledWith(COMPLAINT);
  });
});

describe("the notice of a dashboard refund matched by itself (#5535)", () => {
  const MATCHED: ReplayableAdminAlert = { kind: "dashboard-refund-matched", answerId: "ans-1" };

  it("MUTATION: reads back with the answer's id, and refuses one without it", () => {
    expect(parseStoredReplayableAlert({ label: "l", alert: MATCHED })).toEqual({ label: "l", alert: MATCHED });
    expect(parseStoredReplayableAlert({ label: "l", alert: { kind: "dashboard-refund-matched" } })).toBeNull();
  });

  it("MUTATION: stored with its match and never sent (the app stopped between the two), it is sent once by the sweep; a send afterwards adds none", async () => {
    senders.matched.mockResolvedValue(UNMUTEABLE_ALERT_SENT);
    await oweDashboardRefundMatchedAlerts({ alertCooldown: db.fake.delegate } as never, ["ans-1"]);
    await sweepOnceEverAlerts(new Date(Date.now() + 60_000));
    await sweepOnceEverAlerts(new Date(Date.now() + 120_000));
    await sendDashboardRefundMatchedAlerts(["ans-1"]);

    expect(senders.matched.mock.calls).toEqual([[MATCHED]]);
  });

  it("goes at once after its match, over the copy the match stored, and is not sent again", async () => {
    senders.matched.mockResolvedValue(UNMUTEABLE_ALERT_SENT);
    await oweDashboardRefundMatchedAlerts({ alertCooldown: db.fake.delegate } as never, ["ans-1", "ans-2"]);
    await sendDashboardRefundMatchedAlerts(["ans-1", "ans-2"]);
    await sweepOnceEverAlerts(new Date(Date.now() + 60_000));

    expect(senders.matched.mock.calls).toEqual([[MATCHED], [{ ...MATCHED, answerId: "ans-2" }]]);
  });
});

describe("a caller whose trigger is redelivered: throwIfUnstored (#5469)", () => {
  const COMPLAINT: ReplayableAdminAlert = { kind: "email-complaint", suppressionId: "sup-9", complaintType: "abuse", complainedEmailLogId: null };
  const KEY9 = "email-complaint:sup-9:fb-9";
  const raiseComplaint = (throwIfUnstored = true) =>
    sendReplayableAdminAlertOnceEver({ key: KEY9, label: "email complaint alert", context: {}, alert: COMPLAINT, throwIfUnstored });
  const dbStoreFails = () =>
    db.fake.intercept("create", async () => {
      throw new Error("connection lost");
    });
  // Unstored means the disk refused it too (#5297): the spool directory sits under a file.
  const storeFails = () => {
    dbStoreFails();
    const spool = process.env.ADMIN_ALERT_SPOOL_DIR!;
    mkdirSync(spool, { recursive: true });
    writeFileSync(path.join(spool, "a-file"), "");
    vi.stubEnv("ADMIN_ALERT_SPOOL_DIR", path.join(spool, "a-file", "spool"));
  };
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("does not throw when the database refuses the alert but the disk keeps it (#5297)", async () => {
    dbStoreFails();
    senders.complaint.mockRejectedValueOnce(new Error("transport down"));

    await expect(raiseComplaint()).resolves.toBe(false);
    expect(readdirSync(process.env.ADMIN_ALERT_SPOOL_DIR!)).toHaveLength(1);
  });

  it("MUTATION: throws when the alert could not be stored and its send failed, leaving nothing behind", async () => {
    storeFails();
    senders.complaint.mockRejectedValueOnce(new Error("transport down"));

    await expect(raiseComplaint()).rejects.toBeInstanceOf(ReplayableAlertNotStoredError);
    expect(db.fake.rows.has(onceEverOwedKey(KEY9))).toBe(false);
  });

  it("MUTATION: throws when unstored and nobody received it, and the redelivery stores it for the sweep", async () => {
    storeFails();
    senders.complaint.mockResolvedValueOnce({ ...UNMUTEABLE_ALERT_SENT, recipients: 0, sent: 0 });

    await expect(raiseComplaint()).rejects.toBeInstanceOf(ReplayableAlertNotStoredError);
    await expect(raiseComplaint(), "the redelivery, the claim deferred").resolves.toBe(false);
    expect(db.fake.rows.has(onceEverOwedKey(KEY9))).toBe(true);
    expect(senders.complaint).toHaveBeenCalledTimes(1);
  });

  it("does not throw when unstored but the alert went out", async () => {
    storeFails();
    senders.complaint.mockResolvedValueOnce(UNMUTEABLE_ALERT_SENT);

    await expect(raiseComplaint()).resolves.toBe(true);
  });

  it("MUTATION: every other caller keeps the old default: logged, never thrown", async () => {
    storeFails();
    senders.complaint.mockRejectedValueOnce(new Error("transport down"));

    await expect(raiseComplaint(false)).resolves.toBe(false);
  });
});

describe("a withdrawn alert (#5469)", () => {
  const COMPLAINT: ReplayableAdminAlert = { kind: "email-complaint", suppressionId: "sup-8", complaintType: "abuse", complainedEmailLogId: null };
  const KEY8 = "email-complaint:sup-8:fb-8";
  const raiseComplaint = () => sendReplayableAdminAlertOnceEver({ key: KEY8, label: "email complaint alert", context: {}, alert: COMPLAINT });

  it("MUTATION: is closed for good: the claim kept, the stored copy settled, logged at info, never sent", async () => {
    senders.complaint.mockResolvedValueOnce(ALERT_WITHDRAWN);

    await expect(raiseComplaint()).resolves.toBe(true);
    expect(db.fake.rows.has(onceEverOwedKey(KEY8))).toBe(false);
    expect(db.fake.rows.has(KEY8), "the claim is kept").toBe(true);
    expect(logger.info).toHaveBeenCalledWith(expect.anything(), expect.stringContaining("was withdrawn"));
    expect(logger.error).not.toHaveBeenCalled();

    await sweepOnceEverAlerts(new Date(Date.now() + 2 * 86_400_000));
    await expect(raiseComplaint(), "a redelivery").resolves.toBe(false);
    expect(senders.complaint).toHaveBeenCalledTimes(1);
  });

  it("MUTATION: one withdrawn on the sweep's re-send is settled there, with no error", async () => {
    senders.complaint.mockRejectedValueOnce(new Error("transport down")).mockResolvedValueOnce(ALERT_WITHDRAWN);

    await raiseComplaint();
    await sweepOnceEverAlerts(new Date(Date.now() + 60_000));
    await sweepOnceEverAlerts(new Date(Date.now() + 8 * 86_400_000));

    expect(senders.complaint).toHaveBeenCalledTimes(2);
    expect(db.fake.rows.has(onceEverOwedKey(KEY8))).toBe(false);
    expect(logger.error).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("Gave up"));
  });
});
