import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
import { matchesWhere } from "./support/prisma-where";

/**
 * #4669: one retry owner per lost copy of a caller-retried admin alert - the
 * settlement-figure alert (#4446, the marker retries it), the two Stripe
 * payment alerts (#4647) and the Stripe dispute alert (#4911), which Stripe's
 * redelivery retries.
 *
 * - One recipient's copy fails while another's goes out: the owner sees "sent"
 *   and never retries, so the email retry cron replays exactly that copy, once.
 * - Every copy fails: the attempt's rows are released before the owner hears
 *   about it, so the cron replays nothing and the owner's retry sends one copy
 *   to each recipient.
 * - The cron claims a copy before the release (a send that hung past its
 *   backoff): the release rolls back, the cron owns every copy, and the owner
 *   keeps its claim.
 *
 * Real from the owner to the transport: the owners (`raiseCashSettlementAlert`,
 * `recordUnrecognisedStripePayment`, `recordUnmatchedAppStripePayment`,
 * `recordStripeDispute`), the
 * unmuteable sender, `sendEmail` and its EmailLog rows, the release, and
 * `retryFailedEmails`. The doubles are the store (in-memory tables filtered by
 * the shared `matchesWhere`, with a transaction that rolls back on a throw),
 * the transport (fails per recipient, counts what went out), and settings.
 *
 * What it cannot model: a cron run that READ a row before the release and
 * claims it after. This store runs each statement whole, with no row locks, so
 * that interleaving needs PostgreSQL; `caller-retried-alert-release.realdb.test.ts`
 * forces both orders there.
 */
type Row = Record<string, unknown> & { id: string };

const TREASURER = "treasurer@example.test";
const DEPUTY = "deputy.treasurer@example.test";

const state = vi.hoisted(() => ({
  emailLogs: new Map<string, Record<string, unknown> & { id: string }>(),
  stripeRows: new Map<string, Record<string, unknown> & { id: string; stripePaymentIntentId: string }>(),
  disputeRows: new Map<string, Record<string, unknown> & { id: string; stripeDisputeId: string }>(),
  cooldowns: new Map<string, Date>(),
  markers: new Map<string, { id: string; snapshot: unknown }>(),
  /** Every message the transport accepted; each test sends one alert. */
  delivered: [] as string[],
  failFor: new Set<string>(),
  /** A send to this recipient waits for `release` before it fails. */
  hang: null as null | { to: string; until: Promise<void> },
  /** The next transaction throws before it runs, as a database fault would. */
  transactionFails: false,
  /** False makes `sendEmail` keep no body, as for a recipient it redacts in logs. */
  persistBodies: true,
}));

function emailLogDelegate(store: Map<string, Row>) {
  return {
    create: async ({ data }: { data: Record<string, unknown> }) => {
      const row: Row = {
        id: `email_${store.size + 1}`,
        htmlBody: null,
        bookingRetryHtmlBody: null,
        bookingId: null,
        bookingDetailLinkIncluded: null,
        bookingBodyOverrideApplied: null,
        bookingRecipientMemberId: null,
        deliveryBlockReason: null,
        errorMessage: null,
        messageId: null,
        sentAt: null,
        attempts: 1,
        createdAt: new Date(),
        ...data,
      };
      store.set(row.id, row);
      return row;
    },
    update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
      const row = store.get(where.id);
      if (!row) throw new Error("missing EmailLog row");
      return Object.assign(row, data);
    },
    updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Record<string, unknown> }) => {
      let count = 0;
      for (const row of store.values()) {
        if (!matchesWhere(row, where)) continue;
        Object.assign(row, data);
        count += 1;
      }
      return { count };
    },
    findMany: async ({ where, take }: { where: Record<string, unknown>; take?: number }) =>
      [...store.values()].filter((row) => matchesWhere(row, where)).slice(0, take),
    count: async ({ where }: { where: Record<string, unknown> }) =>
      [...store.values()].filter((row) => matchesWhere(row, where)).length,
  };
}

// ALP-1230: the refunds the notice lists, read through the real doors in `bank-refund-beside-its-note.realdb.test.ts`.
vi.mock("@/lib/xero-inbound/refunds-on-record", () => ({ readRefundsOnRecord: async () => [] }));
vi.mock("@/lib/prisma", () => {
  const prisma: Record<string, unknown> = {
    // ALP-1230: the held refund still waits for its answer, so its notice is still owed.
    refundRequest: { count: async () => 1 },
    emailLog: emailLogDelegate(state.emailLogs),
    unrecognisedStripePayment: {
      findUnique: async ({ where }: { where: { stripePaymentIntentId?: string; id?: string } }) => {
        if (where.stripePaymentIntentId) return state.stripeRows.get(where.stripePaymentIntentId) ?? null;
        return [...state.stripeRows.values()].find((row) => row.id === where.id) ?? null;
      },
      createMany: async ({ data }: { data: (Record<string, unknown> & { stripePaymentIntentId: string })[] }) => {
        let count = 0;
        for (const row of data) {
          if (state.stripeRows.has(row.stripePaymentIntentId)) continue;
          state.stripeRows.set(row.stripePaymentIntentId, { ...row, id: `usp_${state.stripeRows.size + 1}`, alertedAt: null });
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = [...state.stripeRows.values()].find((item) => item.id === where.id);
        if (!row) throw new Error("missing row");
        return Object.assign(row, data);
      },
    },
    // #4911: the dispute's own row; the capture it names is not the app's.
    stripeDispute: {
      findUnique: async ({ where }: { where: { stripeDisputeId?: string; id?: string } }) => {
        if (where.stripeDisputeId) return state.disputeRows.get(where.stripeDisputeId) ?? null;
        return [...state.disputeRows.values()].find((row) => row.id === where.id) ?? null;
      },
      findUniqueOrThrow: async ({ where }: { where: { id: string } }) => {
        const row = [...state.disputeRows.values()].find((item) => item.id === where.id);
        if (!row) throw new Error("missing dispute row");
        return row;
      },
      createMany: async ({ data }: { data: (Record<string, unknown> & { stripeDisputeId: string })[] }) => {
        let count = 0;
        for (const row of data) {
          if (state.disputeRows.has(row.stripeDisputeId)) continue;
          state.disputeRows.set(row.stripeDisputeId, {
            ...row,
            id: `sd_${state.disputeRows.size + 1}`,
            openedAlertedAt: null,
            closedAlertedAt: null,
          });
          count += 1;
        }
        return { count };
      },
      update: async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = [...state.disputeRows.values()].find((item) => item.id === where.id);
        if (!row) throw new Error("missing dispute row");
        return Object.assign(row, data);
      },
    },
    paymentTransaction: { findUnique: async () => null },
    payment: { findFirst: async () => null },
    groupBookingSettlement: { findUnique: async () => null },
    booking: {
      findUnique: async () => null,
      findUniqueOrThrow: async () => ({ ...booking, member: { firstName: "Test", lastName: "Member" }, organisation: null }),
    },
    $executeRaw: async () => 1,
    alertCooldown: {
      updateMany: async ({ where, data }: { where: Record<string, unknown> & { key: string }; data: { lastAlertedAt?: Date } }) => {
        const held = state.cooldowns.get(where.key);
        if (!held || !matchesWhere({ key: where.key, lastAlertedAt: held }, where)) return { count: 0 };
        // #5255: the alert's email row confirms its claim; only the stamp is kept here.
        if (data.lastAlertedAt) state.cooldowns.set(where.key, data.lastAlertedAt);
        return { count: 1 };
      },
      create: async ({ data }: { data: { key: string; lastAlertedAt: Date } }) => {
        if (state.cooldowns.has(data.key)) {
          throw Object.assign(new Error("Unique constraint failed"), { code: "P2002", clientVersion: "test" });
        }
        state.cooldowns.set(data.key, data.lastAlertedAt);
        return data;
      },
      deleteMany: async ({ where }: { where: { key: string; lastAlertedAt: Date } }) => {
        const held = state.cooldowns.get(where.key);
        if (!held || held.getTime() !== where.lastAlertedAt.getTime()) return { count: 0 };
        state.cooldowns.delete(where.key);
        return { count: 1 };
      },
      findMany: async ({ where }: { where: { key: { in: string[] }; lastAlertedAt: unknown } }) =>
        [...state.cooldowns]
          .map(([key, lastAlertedAt]) => ({ key, lastAlertedAt }))
          .filter((row) => matchesWhere(row, where)),
    },
    bookingEvent: {
      findMany: async ({ where }: { where: { snapshot: { equals: unknown } } }) =>
        [...state.markers.values()]
          .filter((marker) => (marker.snapshot as { kind: string }).kind === where.snapshot.equals)
          .map((marker) => ({ id: marker.id, bookingId: "booking_4669", snapshot: structuredClone(marker.snapshot) })),
      findUnique: async ({ where }: { where: { id: string } }) => {
        const marker = state.markers.get(where.id);
        return marker ? { snapshot: structuredClone(marker.snapshot) } : null;
      },
      update: async ({ where, data }: { where: { id: string }; data: { snapshot: unknown } }) => {
        const marker = state.markers.get(where.id);
        if (!marker) throw new Error("missing marker");
        marker.snapshot = data.snapshot;
        return marker;
      },
      updateMany: async ({ where, data }: { where: { id: string; snapshot: { equals: unknown } }; data: { snapshot: unknown } }) => {
        const marker = state.markers.get(where.id);
        if (!marker || JSON.stringify(marker.snapshot) !== JSON.stringify(where.snapshot.equals)) return { count: 0 };
        marker.snapshot = data.snapshot;
        return { count: 1 };
      },
    },
    member: {
      // Two Finance editors; `hasAdminAreaAccess` below admits them.
      findMany: async () => [
        { email: TREASURER, canLogin: true, accessRoles: [] },
        { email: DEPUTY, canLogin: true, accessRoles: [] },
      ],
    },
    environmentSafetySettings: { findUnique: async () => null },
    emailTemplateOverride: { findUnique: async () => null },
  };
  // All or nothing, as PostgreSQL: a throw puts every EmailLog row back.
  prisma.$transaction = async (work: (tx: typeof prisma) => Promise<unknown>) => {
    if (state.transactionFails) {
      state.transactionFails = false;
      throw new Error("database blip");
    }
    const before = new Map([...state.emailLogs].map(([id, row]) => [id, structuredClone(row)]));
    try {
      return await work(prisma);
    } catch (err) {
      state.emailLogs.clear();
      for (const [id, row] of before) state.emailLogs.set(id, row);
      throw err;
    }
  };
  return { prisma };
});

vi.mock("@/lib/admin-permissions", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/admin-permissions")),
  hasAdminAreaAccess: () => true,
}));

vi.mock("@/lib/email-admin-alert-escalation", () => ({
  recordAdminAlertDeliveryEscalation: vi.fn(async () => {}),
}));

vi.mock("@/lib/stripe", () => ({
  findCheckoutSessionForPaymentIntent: async () => null,
}));

vi.mock("@/lib/stripe-charge", () => ({
  getChargePaymentIntentId: async () => null,
}));

vi.mock("@/lib/email/admin-alert-xero-links", () => ({
  stampXeroOrganisation: async (url: string | null) => url,
}));

/** The transport: fails for `failFor`, holds a `hang` recipient, counts every message that goes out; `persistBodies` gates retention. */
vi.mock("@/lib/email/internal", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/email/internal");
  return {
    ...actual,
    shouldPersistEmailHtml: (templateName: string) => state.persistBodies && actual.shouldPersistEmailHtml(templateName),
    getEmailTransporter: async () => ({
      transporter: {
        sendMail: async (message: { to: string }) => {
          if (state.hang?.to === message.to) {
            const { until } = state.hang;
            state.hang = null;
            await until;
            throw new Error("SMTP timed out");
          }
          if (state.failFor.has(message.to)) throw new Error("SMTP throttled");
          state.delivered.push(message.to);
          return { messageId: `msg_${state.delivered.length}` };
        },
      },
      modeLabel: "test",
    }),
    logDeliveredTransport: () => {},
  };
});

vi.mock("@/lib/email-message-settings", async (importOriginal) => {
  const settings = {
    clubName: "Test Club",
    bookingsName: "Test Club Bookings",
    lodgeName: "Test Lodge",
    emailFromName: "Test Club",
    supportEmail: "support@example.test",
    contactEmail: "contact@example.test",
    publicUrl: "https://bookings.example.test",
    lodgeTravelNote: "",
    doorCode: null,
  };
  return {
    ...((await importOriginal()) as typeof import("@/lib/email-message-settings")),
    applyEmailMessageSettingsToHtml: (html: string) => html,
    applyEmailMessageSettingsToSubject: (subject: string) => subject,
    formatEmailFromAddressWithSettings: () => "Club <club@example.test>",
    loadEmailMessageSettings: async () => settings,
    loadEmailMessageSettingsForLodge: async () => settings,
  };
});

vi.mock("@/lib/email-theme", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email-theme")),
  emailPalette: () => ({
    gold: "#e7b83f",
    charcoal: "#374151",
    deep: "#1f2937",
    mist: "#e5e7eb",
    snow: "#ffffff",
    ridge: "#6b7280",
  }),
  ensureEmailPaletteReady: async () => ({ source: "club-theme" as const }),
  renderEmailHtml: async <T,>(build: () => T) => build(),
}));

vi.mock("@/lib/email-suppression", () => ({
  getActiveEmailSuppression: async () => null,
  normalizeEmailAddress: (value: string) => value.trim().toLowerCase(),
}));

vi.mock("@/lib/email-delivery", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/email-delivery")),
  resolveEmailDeliveryConfig: () => ({ ok: true, transportOptions: { host: "smtp.example.test" }, issues: [] }),
  resolveEmailTransportKind: () => "live-provider",
}));

vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { retryFailedEmails } from "@/lib/cron-email-retry";
import { sendUnmuteableAdminAlert } from "@/lib/email/admin-alerts-shared";
import { releaseUnreceivedAlertCopies } from "@/lib/email/caller-retried-alert";
import { BANK_REFUND_HELD_EVENT_KIND, IB_LATE_CASH_UNPROVED_EVENT_KIND, IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND } from "@/lib/manual-settlement-reversal-event";
import {
  recordUnmatchedAppStripePayment,
  recordUnrecognisedStripePayment,
  UnrecognisedStripePaymentAlertNotSentError,
} from "@/lib/unrecognised-stripe-payment";
import { recordStripeDispute, StripeDisputeAlertNotSentError } from "@/lib/stripe-dispute";
import { sendOwedLateCashNotices } from "@/lib/xero-inbound/late-cash-notice";
import { sendOwedBankRefundHeldAlerts } from "@/lib/xero-inbound/unproved-note-refund";
import { raiseCashSettlementAlert } from "@/lib/xero-inbound/settle-from-cash-notice";
import { declareEnvironmentRole, undeclareEnvironmentRole } from "./helpers/environment-role";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const MINUTE = 60_000;
const CREATED = Date.parse("2026-06-30T21:00:00.000Z") / 1000;

/**
 * One alert and its owner. `deliver` is the owner's first send; `retry` is
 * its own retry (Stripe's redelivery, or the inbound cron's pass over a pending
 * marker); `retried` says the owner will retry, `kept` that it will not.
 */
interface Owner {
  name: string;
  template: string;
  deliver: () => Promise<void>;
  retry: () => Promise<void>;
  /** The owner holds its claim: it will not send this alert again. */
  kept: () => boolean;
}

function stripeOwner(name: string, template: string, metadata: Record<string, string>): Owner {
  const intent = {
    id: "pi_4669",
    object: "payment_intent",
    amount: 5000,
    amount_received: 5000,
    currency: "nzd",
    created: CREATED,
    description: null,
    latest_charge: "ch_4669",
    metadata,
  } as unknown as Stripe.PaymentIntent;
  const event = { id: "evt_4669", livemode: true, type: "payment_intent.succeeded", created: CREATED } as Stripe.Event;
  const record = () =>
    metadata.bookingId
      ? recordUnmatchedAppStripePayment(intent, event, CLUB_FORMAT_TEST, { bookingId: metadata.bookingId, matchedKind: null })
      : recordUnrecognisedStripePayment(intent, event, CLUB_FORMAT_TEST);
  return {
    name,
    template,
    deliver: async () => {
      await record().catch((err) => {
        // The webhook fails so Stripe redelivers: the owner's retry signal.
        if (!(err instanceof UnrecognisedStripePaymentAlertNotSentError)) throw err;
      });
    },
    retry: async () => {
      await record();
    },
    kept: () => state.stripeRows.get("pi_4669")?.alertedAt instanceof Date,
  };
}

/** #4911: a dispute opened on a capture; Stripe's redelivery of the event is the owner's retry. */
function disputeOwner(): Owner {
  const dispute = {
    id: "dp_4669",
    object: "dispute",
    amount: 5000,
    currency: "nzd",
    reason: "fraudulent",
    status: "needs_response",
    created: CREATED,
    charge: "ch_4669",
    payment_intent: "pi_4669",
    balance_transactions: [],
  } as unknown as Stripe.Dispute;
  const event = { id: "evt_dispute_4669", livemode: true, type: "charge.dispute.created", created: CREATED } as Stripe.Event;
  const record = () => recordStripeDispute(dispute, event, CLUB_FORMAT_TEST);
  return {
    name: "the Stripe dispute alert (#4911)",
    template: "admin-stripe-dispute",
    deliver: async () => {
      await record().catch((err) => {
        if (!(err instanceof StripeDisputeAlertNotSentError)) throw err;
      });
    },
    retry: async () => {
      await record();
    },
    kept: () => state.disputeRows.get("dp_4669")?.openedAlertedAt instanceof Date,
  };
}

const MARKER_ID = "marker_4669";
const booking = { checkIn: new Date("2026-07-10T00:00:00Z"), checkOut: new Date("2026-07-12T00:00:00Z") };
const raiseSettlement = () =>
  raiseCashSettlementAlert({
    payment: { id: "payment_4669", bookingId: "booking_4669", booking },
    memberName: "Test Member",
    marker: { id: MARKER_ID, snapshot: structuredClone(state.markers.get(MARKER_ID)!.snapshot) } as never,
    invoiceId: "invoice_4669",
    format: CLUB_FORMAT_TEST,
  });

const settlementOwner: Owner = {
  name: "the bank-transfer settlement figure alert (#4446)",
  template: "admin-bank-transfer-settlement-figure",
  deliver: raiseSettlement,
  retry: raiseSettlement,
  kept: () => typeof (state.markers.get(MARKER_ID)!.snapshot as { alertSentAt: unknown }).alertSentAt === "string",
};

/** ALP-1131: the marker's own sender, whose retry is a later delivery or the inbound cron. */
const LATE_CASH_MARKER_ID = "marker_1131";
const raiseLateCash = async () => {
  await sendOwedLateCashNotices({ paymentId: "payment_4669" }, CLUB_FORMAT_TEST);
};
const lateCashOwner: Owner = {
  name: "the notice of late cash on a cancelled booking's invoice (ALP-1131)",
  template: "admin-late-cash-after-cancel",
  deliver: raiseLateCash,
  retry: raiseLateCash,
  kept: () => typeof (state.markers.get(LATE_CASH_MARKER_ID)!.snapshot as { alertSentAt: unknown }).alertSentAt === "string",
};

/** ALP-1230: a refund on hold, by the same marker sender. */
const HELD_REFUND_MARKER_ID = "marker_1230";
const raiseHeldRefund = async () => {
  await sendOwedBankRefundHeldAlerts({ paymentId: "payment_4669" }, CLUB_FORMAT_TEST);
};
const heldRefundOwner: Owner = {
  name: "the notice of a bank transfer refund on hold (ALP-1230)",
  template: "admin-bank-refund-held",
  deliver: raiseHeldRefund,
  retry: raiseHeldRefund,
  kept: () => typeof (state.markers.get(HELD_REFUND_MARKER_ID)!.snapshot as { alertSentAt: unknown }).alertSentAt === "string",
};

const OWNERS: Owner[] = [
  settlementOwner,
  lateCashOwner,
  heldRefundOwner,
  stripeOwner("the unrecognised Stripe payment alert (#4532)", "admin-unrecognised-stripe-payment", {}),
  stripeOwner("the unmatched app Stripe payment alert (#4624)", "admin-unmatched-app-stripe-payment", { bookingId: "booking-1" }),
  disputeOwner(),
];

const alertRows = (template: string) => [...state.emailLogs.values()].filter((row) => row.templateName === template);
const deliveredTo = () => [...state.delivered].sort();

/** Let in-flight sends run until `ready` holds; only `Date` is faked, so real ticks pass. */
async function until(ready: () => boolean) {
  for (let tick = 0; tick < 200 && !ready(); tick += 1) await new Promise((resolve) => setImmediate(resolve));
  expect(ready()).toBe(true);
}

describe("a caller-retried admin alert has one retry owner per lost copy (#4669)", () => {
  let start: Date;
  const at = (minutes: number) => vi.setSystemTime(new Date(start.getTime() + minutes * MINUTE));

  beforeEach(() => {
    start = new Date();
    state.emailLogs.clear();
    state.stripeRows.clear();
    state.disputeRows.clear();
    state.cooldowns.clear();
    state.markers.clear();
    state.markers.set(MARKER_ID, {
      id: MARKER_ID,
      snapshot: {
        kind: IB_SETTLEMENT_FIGURE_CHECK_EVENT_KIND, invoiceId: "invoice_4669", invoiceNumber: "INV-4669",
        refusal: "folded-refund", recordedCents: 10000, cashCents: 12000, cashComplete: true,
        owedCents: null, hasSupplementaryInvoice: false, alertSentAt: null,
      },
    });
    state.markers.set(LATE_CASH_MARKER_ID, {
      id: LATE_CASH_MARKER_ID,
      snapshot: {
        kind: IB_LATE_CASH_UNPROVED_EVENT_KIND, paymentId: "payment_4669", invoiceId: "invoice_4669", invoiceNumber: "INV-4669",
        invoiceCashCents: 15000, receiptCents: 10000, toldOfCents: null, justRecordedCents: 0, otherInvoice: false, sharedInvoice: false,
        alertClaimedAt: null, alertSentAt: null,
      },
    });
    state.markers.set(HELD_REFUND_MARKER_ID, {
      id: HELD_REFUND_MARKER_ID,
      snapshot: {
        kind: BANK_REFUND_HELD_EVENT_KIND, paymentId: "payment_4669", refundRequestId: "held_booking-1_1", manualRefundTaskId: null, cents: 20000,
        notes: [{ creditNoteId: "note-1", creditNoteNumber: "CN-1", cents: 20000, recordedAt: null }], refundRaisedAt: null, alertClaimedAt: null, alertSentAt: null,
      },
    });
    state.delivered = [];
    state.failFor = new Set();
    state.hang = null;
    state.transactionFails = false;
    state.persistBodies = true;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("NEXTAUTH_URL", "https://bookings.example.test");
    declareEnvironmentRole("production");
  });

  afterEach(() => {
    vi.setSystemTime(start);
    vi.unstubAllEnvs();
  });

  it.each(OWNERS)("$name: the cron replays the one copy a recipient lost, once", async (owner) => {
    state.failFor = new Set([DEPUTY]);
    await owner.deliver();

    expect(deliveredTo()).toEqual([TREASURER]);
    expect(owner.kept()).toBe(true);
    const lost = alertRows(owner.template).find((row) => row.to === DEPUTY);
    expect(lost).toEqual(expect.objectContaining({ status: "FAILED", htmlBody: expect.any(String), attempts: 1 }));

    // The deputy's mailbox recovers; the cron runs past its backoff and replays that copy.
    state.failFor = new Set();
    at(16);
    await retryFailedEmails();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());

    // Neither a later cron run nor the owner sends anything more.
    at(60);
    await retryFailedEmails();
    await owner.retry();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
  });

  it.each(OWNERS)("$name: when every copy fails the cron replays nothing and the owner's retry sends one each", async (owner) => {
    state.failFor = new Set([TREASURER, DEPUTY]);
    await owner.deliver();

    expect(deliveredTo()).toEqual([]);
    expect(owner.kept()).toBe(false);
    expect(alertRows(owner.template)).toEqual([
      expect.objectContaining({ status: "FAILED", htmlBody: null, attempts: 1 }),
      expect.objectContaining({ status: "FAILED", htmlBody: null, attempts: 1 }),
    ]);

    // The transport recovers. The cron, past its backoff, has nothing of this alert's to replay.
    state.failFor = new Set();
    at(16);
    await retryFailedEmails();
    expect(deliveredTo()).toEqual([]);

    // The owner's own retry (past the settlement claim's ten minutes) sends one copy to each.
    await owner.retry();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
    expect(owner.kept()).toBe(true);

    at(60);
    await retryFailedEmails();
    await owner.retry();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
  });

  it.each(OWNERS)("$name: a copy the cron claimed first keeps every copy with the cron, and the owner does not retry", async (owner) => {
    // The deputy's send hangs past the cron's backoff; the treasurer's fails at once.
    let release!: () => void;
    state.failFor = new Set([TREASURER, DEPUTY]);
    state.hang = { to: DEPUTY, until: new Promise<void>((resolve) => (release = resolve)) };
    const first = owner.deliver();
    await until(() => alertRows(owner.template).some((row) => row.to === TREASURER && row.status === "FAILED"));

    // Meanwhile the cron claims and delivers the treasurer's copy.
    state.failFor = new Set([DEPUTY]);
    at(16);
    await retryFailedEmails();
    expect(deliveredTo()).toEqual([TREASURER]);

    // The deputy's send now fails: nobody received the first attempt, but the cron holds a copy.
    release();
    await first;
    expect(owner.kept()).toBe(true);
    const deputyCopy = alertRows(owner.template).find((row) => row.to === DEPUTY);
    expect(deputyCopy).toEqual(expect.objectContaining({ status: "FAILED", htmlBody: expect.any(String), attempts: 1 }));

    // The cron replays the deputy's copy once; the owner sends nothing.
    state.failFor = new Set();
    at(32);
    await retryFailedEmails();
    at(60);
    await retryFailedEmails();
    await owner.retry();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
  });

  it("leaves a send nobody received to its owner when the release itself fails, one of the two duplicates it accepts", async () => {
    const owner = OWNERS[0];
    state.failFor = new Set([TREASURER, DEPUTY]);
    state.transactionFails = true;
    await owner.deliver();

    // The owner was told nobody received it, so it retries rather than lose it.
    expect(owner.kept()).toBe(false);
    expect(alertRows(owner.template).map((row) => row.htmlBody)).toEqual([expect.any(String), expect.any(String)]);
    state.failFor = new Set();
    at(16);
    await owner.retry();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
  });

  it("leaves an unmuteable alert nobody else retries to the cron, even when every copy failed", async () => {
    state.failFor = new Set([TREASURER, DEPUTY]);
    const outcome = await sendUnmuteableAdminAlert({
      subject: "A late capture was refunded",
      html: "<p>late capture</p>",
      templateName: "admin-late-capture-auto-refund",
      requirement: { area: "finance", level: "edit" },
    });
    expect(outcome).toBe("undelivered");
    const rows = alertRows("admin-late-capture-auto-refund");
    expect(rows.map((row) => row.htmlBody)).toEqual([expect.any(String), expect.any(String)]);

    state.failFor = new Set();
    at(16);
    await retryFailedEmails();
    at(60);
    await retryFailedEmails();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
  });

  it("releases an environment-withheld copy with a message naming its owner, and leaves it out of the review queue", async () => {
    const owner = OWNERS[1];
    // Nothing has declared the role: both copies are held back as a fault.
    undeclareEnvironmentRole();
    await owner.deliver();
    expect(owner.kept()).toBe(false);
    const rows = alertRows(owner.template);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toEqual(expect.objectContaining({ status: "FAILED", htmlBody: null, attempts: 1 }));
      expect(row.deliveryBlockReason).not.toBeNull();
      expect(row.errorMessage).toMatch(/sent again by the alert's own retry/);
    }

    // The role is declared; the cron has nothing to replay and the owner sends one each.
    declareEnvironmentRole("production");
    at(16);
    await retryFailedEmails();
    expect(deliveredTo()).toEqual([]);
    await owner.retry();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
  });
  it("reads an environment fault written at the retry ceiling with no body as no cron claim, so the owner still retries", async () => {
    const owner = OWNERS[1];
    // A copy kept with no body (a recipient redacted in logs, say), held back as
    // a fault: the gate writes it straight to the retry ceiling.
    state.persistBodies = false;
    undeclareEnvironmentRole();
    await owner.deliver();

    const rows = alertRows(owner.template);
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(row).toEqual(expect.objectContaining({ status: "FAILED", htmlBody: null, attempts: 3 }));
      expect(row.deliveryBlockReason).not.toBeNull();
    }
    // Not "the cron holds a copy": the sender said undelivered and the owner kept no claim.
    expect(owner.kept()).toBe(false);

    state.persistBodies = true;
    declareEnvironmentRole("production");
    at(16);
    await retryFailedEmails();
    expect(deliveredTo()).toEqual([]);
    await owner.retry();
    expect(deliveredTo()).toEqual([DEPUTY, TREASURER].sort());
    expect(owner.kept()).toBe(true);
  });

  it("the sender reports a total failure at the ceiling as undelivered, not queued for retry", async () => {
    state.persistBodies = false;
    undeclareEnvironmentRole();
    const outcome = await sendUnmuteableAdminAlert({
      subject: "A Stripe payment the app did not create",
      html: "<p>unrecognised</p>",
      templateName: "admin-unrecognised-stripe-payment",
      requirement: { area: "finance", level: "edit" },
    });
    expect(outcome).toBe("undelivered");
  });

  it("counts the cron's claim of an environment-withheld copy while its send is in flight, whose block reason the claim leaves set", async () => {
    const seed = (id: string, extra: Record<string, unknown>) =>
      state.emailLogs.set(id, {
        id,
        to: TREASURER,
        templateName: "admin-unrecognised-stripe-payment",
        status: "FAILED",
        attempts: 1,
        htmlBody: `<p>alert ${id}</p>`,
        bookingRetryHtmlBody: null,
        deliveryBlockReason: "ENVIRONMENT_DECLARATION_MISSING",
        errorMessage: "queued until the role is declared",
        ...extra,
      });
    seed("email_claimed", { status: "QUEUED", attempts: 2 });
    seed("email_sibling", { to: DEPUTY, deliveryBlockReason: null });

    await expect(
      releaseUnreceivedAlertCopies(["email_claimed", "email_sibling"], "admin-unrecognised-stripe-payment"),
    ).resolves.toBe("cron-holds-a-copy");
    expect(state.emailLogs.get("email_sibling")?.htmlBody).toBe("<p>alert email_sibling</p>");
    expect(state.emailLogs.get("email_claimed")?.htmlBody).toBe("<p>alert email_claimed</p>");
  });
});
