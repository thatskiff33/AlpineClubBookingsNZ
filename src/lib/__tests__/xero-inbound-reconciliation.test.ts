import { Prisma } from "@prisma/client";
import { beforeEach, describe, expect, it, vi } from "vitest";

/** Bound parameters of one tagged `$executeRaw` call, nested key fragments inlined. */
function rawValues(strings: TemplateStringsArray, ...values: unknown[]): readonly unknown[] {
  return Prisma.sql(strings, ...values).values;
}

const mocks = vi.hoisted(() => ({
  releaseBookingPromoRedemptions: vi.fn(async () => 0),
  inboundFindMany: vi.fn(),
  inboundFindUnique: vi.fn(),
  inboundUpdateMany: vi.fn(),
  inboundUpdate: vi.fn(),
  xeroContactCacheUpsert: vi.fn(),
  refreshXeroContactCachesFromContact: vi.fn(),
  processedCreate: vi.fn(),
  processedDeleteMany: vi.fn(),
  transaction: vi.fn(),
  xeroSyncOperationFindMany: vi.fn(),
  xeroSyncCursorFindUnique: vi.fn(),
  xeroSyncCursorCreate: vi.fn(),
  xeroSyncOperationFindFirst: vi.fn(),
  memberFindMany: vi.fn(),
  memberFindUnique: vi.fn(),
  // #2939: `applyInboundMemberContactPatch` now takes the contact-home lock and
  // asks the OTHER table whether this Xero contact is already a school's
  // customer before it claims the link (INV-INT-018). Default: nobody else
  // holds it, which is the ordinary inbound case.
  organisationFindFirst: vi.fn().mockResolvedValue(null),
  memberUpdate: vi.fn(),
  memberCreditAggregate: vi.fn(),
  memberCreditCreate: vi.fn(),
  memberCreditFindMany: vi.fn(),
  // #3792: the late capacity cancel's restore of the booking's applied credit.
  memberCreditCreateMany: vi.fn(),
  // #3792: the inbound sync's restore-row read.
  memberCreditFindUnique: vi.fn(),
  memberCreditUpdate: vi.fn(),
  memberCreditUpdateMany: vi.fn(),
  memberCreditNoteAllocationAggregate: vi.fn(),
  memberCreditNoteAllocationFindMany: vi.fn(),
  memberCreditNoteAllocationFindFirst: vi.fn(),
  // #5204: the app's own overpayment allocations on the paid invoice.
  appCashPaymentFindMany: vi.fn(),
  appCashSliceFindMany: vi.fn(),
  linkFindMany: vi.fn(),
  linkFindFirst: vi.fn(),
  linkUpdateMany: vi.fn(),
  auditLogCreate: vi.fn(),
  bookingFindMany: vi.fn(),
  bookingUpdate: vi.fn(),
  // #2265 (#2319): the guarded claim that clears a stale credit election on a
  // terminal flip.
  bookingUpdateMany: vi.fn(),
  // Split-parent describe helper (getProvisionalNonMemberChildSummary) reads the
  // provisional non-member child via prisma.booking.findFirst; default null =
  // not a split parent.
  bookingFindFirst: vi.fn().mockResolvedValue(null),
  bookingModificationFindMany: vi.fn(),
  paymentFindMany: vi.fn(),
  paymentFindUnique: vi.fn(),
  // #3581: what the booking ledger's settlement sync wrote. A plain array, not
  // a vi.fn(), so this suite's resetAllMocks() cannot wipe the delegate.
  ledgerWrites: [] as Array<Record<string, unknown>>,
  paymentUpdate: vi.fn(),
  paymentUpdateMany: vi.fn(),
  paymentTransactionUpdateMany: vi.fn(),
  paymentTransactionCreate: vi.fn(),
  // #3979: the refunded-total repair asks whether anything was captured before
  // it un-refunds a payment.
  paymentTransactionFindMany: vi.fn(),
  // #3979: the settle reads the payment's rows to decide whether the invoice's
  // cash may be written, and the booking's edits for its cross-check.
  txPaymentTransactionFindMany: vi.fn(),
  txBookingModificationFindMany: vi.fn(),
  txLinkFindMany: vi.fn(),
  // #3979: the settlement-figure marker, written in the settle's transaction
  // and stamped sent after the alert.
  txBookingEventFindFirst: vi.fn(),
  txBookingEventCreate: vi.fn(),
  bookingEventUpdate: vi.fn(),
  memberCreditFindFirst: vi.fn(),
  manualRefundTaskFindFirst: vi.fn(),
  manualRefundTaskCreate: vi.fn(),
  // #3643: the part-payment review cover, read by its marker.
  manualRefundTaskFindUnique: vi.fn(),
  manualRefundTaskFindMany: vi.fn(),
  manualRefundTaskUpdateMany: vi.fn(),
  reconcileBedAllocations: vi.fn(),
  // #2576 §9: an inbound Xero PAID is a confirmation, so it records the bounded
  // hosting re-evaluation with the PAID claim and drains it after the commit.
  enqueueOwnHostingCoverage: vi.fn(),
  settleHostingCoverage: vi.fn(),
  recordBookingEvent: vi.fn(),
  txExecuteRaw: vi.fn<(strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>>(),
  subscriptionFindMany: vi.fn(),
  groupSettlementFindFirst: vi.fn(),
  groupSettlementFindUnique: vi.fn(),
  applyGroupSettlementFromInvoice: vi.fn(),
  syncContactsFromXero: vi.fn(),
  refreshAllMembershipStatuses: vi.fn(),
  startXeroSyncOperation: vi.fn(),
  completeXeroSyncOperation: vi.fn(),
  failXeroSyncOperation: vi.fn(),
  upsertXeroObjectLink: vi.fn(),
  getAuthenticatedXeroClient: vi.fn(),
  withXeroRetry: vi.fn(),
  checkMembershipStatus: vi.fn(),
  // #2109 FIX-3: the inbound reconciler now gates the "looks like a
  // subscription" decision on a STRONG match via hasStrongSubscriptionInvoiceMatch.
  hasStrongSubscriptionInvoiceMatch: vi.fn(),
  settleVoidedBills: vi.fn(async (_invoiceId: string) => undefined),
  buildSubscriptionInvoiceMatchOptions: vi.fn(),
  getAccountMapping: vi.fn(),
  lodgeFindFirst: vi.fn(),
  acquireLodgeCapacityLock: vi.fn(),
  checkCapacity: vi.fn(),
  processWaitlist: vi.fn(),
  txLinkFindFirst: vi.fn(),
  txOperationFindFirst: vi.fn(),
  txOperationFindMany: vi.fn(),
  repairLegacyAppliedCreditNoteAllocationsForBooking: vi.fn(),
}));

// Promo arithmetic is exercised against PostgreSQL in cancelled-booking-promo-release.realdb.test.ts.
vi.mock("@/lib/xero-inbound/note-only-beside-rows", async () => (await import("./support/no-note-beside-rows")).noNoteBesideRows());
vi.mock("@/lib/promo", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/promo")),
  releaseBookingPromoRedemptions: mocks.releaseBookingPromoRedemptions,
}));

// #3599: the credit rows' ledger lines are posted by one sync, proved in its own
// suites and against Postgres; this suite tests what it always tested.
const syncCredits = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("@/lib/booking-ledger-credit-sync", () => ({
  syncBookingLedgerCredits: syncCredits,
}));

// #3611: the cancellation's ledger lines are proved in booking-ledger-cancellation.test.ts and against PostgreSQL; here only the call is observed.
const cancellationLedger = vi.hoisted(() => ({
  postCancellationLedgerLines: vi.fn<(input: unknown) => Promise<void>>(async () => {}),
}));
vi.mock("@/lib/booking-ledger-cancellation-sync", () => cancellationLedger);
// #4628: the PAID claim posts the confirmation's lines; proved against PostgreSQL, observed here.
const confirmationLedger = vi.hoisted(() => ({
  postStoredBookingConfirmationLedgerLines: vi.fn<(...args: unknown[]) => Promise<void>>(async () => {}),
}));
vi.mock("@/lib/booking-ledger-confirmation-sync", () => confirmationLedger);

// ALP-1068: the fold beside an organisation's hand-back runs on PostgreSQL (`recounted-refunded-total.realdb.test.ts`); this store has no payment rows to fold.
const handBackFold = vi.hoisted(() => ({ foldCorrectionBesideHandBack: vi.fn(async () => {}), refundedCentsNoRowShows: vi.fn(async () => 0) }));
vi.mock("@/lib/xero-inbound/organisation-hand-back-fold", () => handBackFold);
// No refund here is known only from its Xero note (ALP-1245): `later-cash-note-only-refund.realdb.test.ts` has those.
const noteOnly = vi.hoisted(() => ({ cents: 0, doubt: null as LateCashNoteRefundDoubt | null }));
vi.mock("@/lib/xero-inbound/note-only-refunds", () => ({ readNoteOnlyRefunds: async () => ({ cents: noteOnly.cents, doubt: noteOnly.doubt }) }));

// #4516 (M4b): the receipt hook runs on PostgreSQL (`member-money-receipts.realdb.test.ts`), not on this fake store.
const receiptDoors = vi.hoisted(() => ({ postBookingReceipts: vi.fn(async () => 0), postHandBackObligation: vi.fn(async () => null) }));
vi.mock("@/lib/member-money/doors", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/lib/member-money/doors")),
  postUnjournaledBookingCreditApplications: vi.fn(async () => {}),
  postMemberCreditGrant: vi.fn(async () => null),
  postMemberCreditRestore: vi.fn(async () => null),
  // #4517 (M5c): a repaired applied-credit row's posting is asserted in `xero-inbound-applied-credit-repair.test.ts`
  // and runs on PostgreSQL in `member-money-credit-writers.realdb.test.ts`.
  postMemberCreditApplication: vi.fn(async () => null),
  postMemberCreditGiveBack: vi.fn(async () => null),
  postBookingReceipts: receiptDoors.postBookingReceipts,
  // #4516 (M4d): the organisation's late cash is a hand-back debt; here, that the delivery asks for it.
  postHandBackObligation: receiptDoors.postHandBackObligation,
}));
// #4519: what a subscription invoice's payments post runs on PostgreSQL (`subscription-journal-writers.realdb.test.ts`).
const subscriptionReceipts = vi.hoisted(() => ({ recordSubscriptionInvoicePayments: vi.fn(async () => {}) }));
vi.mock("@/lib/subscription-xero-receipts", () => subscriptionReceipts);
// ALP-1394: no invoice here is a joining fee's; `joining-fee-ledger.realdb.test.ts` runs those.
const joiningFeeSweep = vi.hoisted(() => vi.fn(async () => ({ repaired: 0, read: 0, failed: 0 })));
vi.mock("@/lib/joining-fee-invoice", () => ({ repairJoiningFeeOfInvoice: async () => false, recordJoiningFeeInvoice: async () => {}, isJoiningFeeInvoiceRole: () => false }));
vi.mock("@/lib/xero-inbound/joining-fee-sweep", () => ({ sweepJoiningFeeInvoices: joiningFeeSweep }));
// #4370: the failed-later recount reads in one read-only snapshot; here it
// runs on the mocked client, and against a real database in
// xero-recount-failed-later-refund.realdb.test.ts.
vi.mock("@/lib/read-only-snapshot", () => ({
  withReadOnlySnapshot: (client: unknown, run: (tx: unknown) => Promise<unknown>) => run(client),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    // #5190 PR 3: the webhook's age-up top-up sync; no test here holds a top-up.
    memberSubscriptionAgeUpAdjustment: {
      findMany: vi.fn(async () => []),
      count: vi.fn(async () => 0),
    },
    xeroInboundEvent: {
      findMany: mocks.inboundFindMany,
      findUnique: mocks.inboundFindUnique,
      updateMany: mocks.inboundUpdateMany,
      update: mocks.inboundUpdate,
    },
    xeroContactCache: {
      upsert: mocks.xeroContactCacheUpsert,
    },
    processedWebhookEvent: {
      create: mocks.processedCreate,
      deleteMany: mocks.processedDeleteMany,
    },
    xeroSyncOperation: {
      findMany: mocks.xeroSyncOperationFindMany,
      // #4531: the retire asks whether an operation on the link's record may still run.
      findFirst: mocks.xeroSyncOperationFindFirst,
    },
    xeroSyncCursor: {
      findUnique: mocks.xeroSyncCursorFindUnique,
      // #4531: the deleted-payment re-check claims its slot before it runs.
      create: mocks.xeroSyncCursorCreate,
    },
    member: {
      findMany: mocks.memberFindMany,
      findUnique: mocks.memberFindUnique,
      update: mocks.memberUpdate,
    },
    memberCredit: {
      aggregate: mocks.memberCreditAggregate,
      create: mocks.memberCreditCreate,
      // #4705: the account-credit note's stamp reads the note's holder and its candidate.
      findFirst: mocks.memberCreditFindFirst,
      findMany: mocks.memberCreditFindMany,
      update: mocks.memberCreditUpdate,
      updateMany: mocks.memberCreditUpdateMany,
    },
    memberCreditNoteAllocation: {
      findMany: mocks.memberCreditNoteAllocationFindMany,
      // #4705: whether an applied slice records the note, before the inbound stamp.
      findFirst: mocks.memberCreditNoteAllocationFindFirst,
    },
    memberCreditCashAllocation: { findMany: mocks.appCashSliceFindMany },
    xeroObjectLink: {
      // #4447: the snapshot read and the unlisted-allocation retire are new
      // reads. They answer [] here, without taking a slot from the ordered
      // `linkFindMany` queue the cases below already set up. A live note still
      // writes each allocation it lists through `writeCurrentCreditNoteAllocations`.
      findMany: (args: { where?: Record<string, unknown>; select?: Record<string, unknown> }) => {
        const where = args?.where ?? {};
        const select = args?.select ?? {};
        const whereKeys = Object.keys(where);
        const selectKeys = Object.keys(select);
        const roleIn = (where.role as { in?: unknown } | undefined)?.in;
        const roles = Array.isArray(roleIn) ? roleIn : [];
        const snapshotRead =
          where.xeroObjectType === "CREDIT_NOTE" &&
          typeof where.xeroObjectId === "string" &&
          whereKeys.length === 2 &&
          selectKeys.length === 1 &&
          select.metadata === true;
        const unlistedAllocationRead =
          where.xeroObjectType === "ALLOCATION" &&
          where.active === true &&
          where.localModel === undefined &&
          roles.includes("MODIFICATION_CREDIT_NOTE_ALLOCATION") &&
          roles.includes("CREDIT_NOTE_ALLOCATION") &&
          where.metadata != null;
        // #4370: the recount's bulk read of each payment's card refund reversals.
        const reversalRead = where.role === "CARD_REFUND_REVERSAL_INVOICE" && typeof where.localId === "object";
        // #5289 C: the read of a payment's primary-invoice links, for the one payment of an invoice.
        const primaryInvoiceLinkRead = where.role === "PRIMARY_INVOICE" && where.NOT !== undefined;
        if (snapshotRead || unlistedAllocationRead || reversalRead || primaryInvoiceLinkRead) return Promise.resolve([]);
        return mocks.linkFindMany(args);
      },
      // #3642: the group-settlement arm looks up an abandoned invoice's link.
      findFirst: mocks.linkFindFirst,
      // #4531: the retire of a payment link Xero confirmed deleted.
      updateMany: mocks.linkUpdateMany,
    },
    auditLog: {
      create: mocks.auditLogCreate,
    },
    booking: {
      findMany: mocks.bookingFindMany,
      findFirst: mocks.bookingFindFirst,
      update: mocks.bookingUpdate,
      updateMany: mocks.bookingUpdateMany,
    },
    bookingModification: {
      findMany: mocks.bookingModificationFindMany,
    },
    payment: {
      // #4449: the allocation write's read of each invoice's one payment, by
      // source, answers none here, without taking a slot from the ordered
      // `paymentFindMany` queue the cases below set up.
      // #5289 C: so does its read by the settle's rule (`bankTransferPaymentIdsOfInvoices`).
      // #5204: the read of the invoice's booking for the app's own overpayment
      // allocations (`loadAppCashAllocationsOfInvoice`) has its own answer too.
      findMany: (args: { where?: Record<string, unknown>; select?: Record<string, unknown> }) =>
        args?.select?.bookingId === true && Object.keys(args.select).length === 1 && typeof args?.where?.xeroInvoiceId === "string"
          ? mocks.appCashPaymentFindMany(args)
          :
        (args?.select?.source === true && args?.where?.xeroInvoiceId !== undefined) ||
        (args?.select?.xeroInvoiceId === true && args?.where?.source === "INTERNET_BANKING" && Array.isArray(args?.where?.OR))
          ? Promise.resolve([])
          : mocks.paymentFindMany(args),
      findUnique: mocks.paymentFindUnique,
      update: mocks.paymentUpdate,
      updateMany: mocks.paymentUpdateMany,
    },
    paymentTransaction: {
      updateMany: mocks.paymentTransactionUpdateMany,
      create: mocks.paymentTransactionCreate,
      findMany: mocks.paymentTransactionFindMany,
    },
    memberSubscription: {
      findMany: mocks.subscriptionFindMany,
    },
    groupBookingSettlement: {
      findFirst: mocks.groupSettlementFindFirst,
      findUnique: mocks.groupSettlementFindUnique,
    },
    bookingEvent: {
      findUnique: async () => ({ snapshot: mocks.txBookingEventCreate.mock.calls.at(-1)?.[0]?.data.snapshot }),
      update: mocks.bookingEventUpdate,
    },
    // #4215: the refunded-total recount reads refund requests paid back; none here.
    manualRefundTask: {
      findMany: () => Promise.resolve([]),
    },
    // #4370: the recount reads card refunds Stripe failed later; none here.
    paymentRecoveryOperation: {
      findMany: () => Promise.resolve([]),
    },
    $transaction: mocks.transaction,
  },
}));

vi.mock("@/lib/logger", () => ({
  default: {
    error: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
  },
}));

// #4095 (PR #4437 review, L2): the alert the incremental invoice reconciliation
// raises for a recount nothing retries.
const xeroSyncErrorAlert = vi.hoisted(() => ({ notifyXeroSyncError: vi.fn() }));
vi.mock("@/lib/xero-error-alert", () => xeroSyncErrorAlert);

// #4449: a kept settle decides the payment's whole refunded total in its own
// transaction. These cases' transactions mock none of the links that decision
// reads, so the keep's decision answers the stored total; the repair's own
// calls run for real. `kept-settle-correction-recount.test.ts` pins the keep's
// use of the decision and the realdb suites drive it.
vi.mock("@/lib/xero-inbound/linked-refunded-total", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-inbound/linked-refunded-total");
  return {
    ...actual,
    decideLinkedRefundedTotalCents: (...args: Parameters<typeof actual.decideLinkedRefundedTotalCents>) =>
      args[2]?.transactionRowsOverride
        ? Promise.resolve(new Map(args[1].map((payment) => [payment.id, { cents: payment.refundedAmountCents, correctionCents: 0 }])))
        : actual.decideLinkedRefundedTotalCents(...args),
  };
});

// A client here that cannot read the payment's refund detail (the keep's fake
// transactions) floors as if that detail were the stored total: a bank
// transfer's total never goes below it, as these cases expect. Any client that
// can read it gets the real floor.
vi.mock("@/lib/xero-inbound/credit-note-bank-transfer-floor", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-inbound/credit-note-bank-transfer-floor");
  return {
    ...actual,
    bankTransferFloorCents: (...args: Parameters<typeof actual.bankTransferFloorCents>) => {
      if (typeof (args[0] as { paymentTransaction?: { aggregate?: unknown } }).paymentTransaction?.aggregate === "function") {
        return actual.bankTransferFloorCents(...args);
      }
      const { payment, xeroDerivedCents } = args[1];
      const heldAtStored = payment.source === "INTERNET_BANKING" && xeroDerivedCents < payment.refundedAmountCents;
      return Promise.resolve({ cents: heldAtStored ? payment.refundedAmountCents : xeroDerivedCents, alert: null });
    },
  };
});

vi.mock("@/lib/xero-applied-credit-allocation-repair", () => ({
  repairLegacyAppliedCreditNoteAllocationsForBooking:
    mocks.repairLegacyAppliedCreditNoteAllocationsForBooking,
}));

vi.mock("@/lib/email", () => ({
  sendBookingConfirmedEmail: vi.fn().mockResolvedValue(undefined),
  sendBookingCancelledEmail: vi.fn().mockResolvedValue(undefined),
  sendAdminPaymentFailureAlert: vi.fn().mockResolvedValue(undefined),
  // #3979: the bank-transfer settlement alert, its own unmuteable mail.
  sendAdminBankTransferSettlementFigureAlert: vi.fn().mockResolvedValue(undefined),
  // ALP-1131: the late-cash notice, its own unmuteable mail.
  sendAdminLateCashAfterCancelAlert: vi.fn().mockResolvedValue("delivered"),
}));

// ALP-1376: the late-capacity cancel's owed notices; on a database, `lodge-full-cancellation-notices.realdb.test.ts`.
vi.mock("@/lib/lodge-full-cancellation-notices", () => ({ recordLodgeFullNoticesOwed: vi.fn(), deliverLodgeFullNotices: vi.fn() }));

vi.mock("@/lib/capacity", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/capacity");

  return {
    ...actual,
    acquireLodgeCapacityLock: mocks.acquireLodgeCapacityLock,
    checkCapacityForGuestRanges: mocks.checkCapacity,
  };
});

vi.mock("@/lib/waitlist", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/waitlist");

  return {
    ...actual,
    processWaitlistForDates: mocks.processWaitlist,
  };
});

vi.mock("@/lib/group-settlement", () => ({
  applyGroupSettlementSucceededFromInvoice: mocks.applyGroupSettlementFromInvoice,
}));

// #2576 §9. Mocked at the module boundary like the bed-allocation and group-settlement
// collaborators above. The real seam reads the booking and the lodge policy through the
// PAID transaction's client, and this suite drives that transaction with a fake — so
// without these the enqueue throws, the whole PAID transition rolls back, and the
// inbound event lands on the FAILED retry backoff. That is the CORRECT production
// behaviour (§8 requires the obligation to commit WITH the transition, the transition is
// idempotent, and a deferred retry is louder than a silently skipped obligation), which
// is why the fix is here in the fixture rather than by making the enqueue best-effort.
vi.mock("@/lib/adult-member-hosting-review", () => ({
  enqueueOwnHostingCoverageReevaluation: mocks.enqueueOwnHostingCoverage,
}));

vi.mock("@/lib/adult-member-hosting-coverage-drain", () => ({
  settleHostingCoverageAfterCommit: mocks.settleHostingCoverage,
}));

vi.mock("@/lib/bed-allocation-lifecycle", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/bed-allocation-lifecycle");

  return {
    ...actual,
    reconcileBedAllocationsForBooking: mocks.reconcileBedAllocations,
    reconcileBedAllocationsForBookingWithLodgeLockHeld:
      mocks.reconcileBedAllocations,
  };
});

vi.mock("@/lib/booking-events", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/booking-events");

  return {
    ...actual,
    recordBookingEvent: mocks.recordBookingEvent,
  };
});

vi.mock("@/lib/xero-sync", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-sync");

  return {
    ...actual,
    startXeroSyncOperation: mocks.startXeroSyncOperation,
    completeXeroSyncOperation: mocks.completeXeroSyncOperation,
    failXeroSyncOperation: mocks.failXeroSyncOperation,
    upsertXeroObjectLink: mocks.upsertXeroObjectLink,
  };
});

vi.mock("@/lib/xero-links", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-links");

  return {
    ...actual,
    buildXeroContactUrl: (id: string) => `https://xero.test/contact/${id}`,
    buildXeroInvoiceUrl: (id: string) => `https://xero.test/invoice/${id}`,
  };
});

// #1208: xero-inbound-reconciliation imports these from the source domain
// modules directly, so the doubles are attached to those modules (the
// `@/lib/xero` facade is gone, #4930); real callXeroApi / XeroDailyLimitError
// from xero-api-client are preserved.
vi.mock("@/lib/xero-api-client", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-api-client");

  return {
    ...actual,
    getAuthenticatedXeroClient: mocks.getAuthenticatedXeroClient,
  };
});

// The club's year-end, resolved once per reconcile (#5259). March by default;
// `vi.fn(impl)` keeps that default through `vi.resetAllMocks()`.
const financialYear = vi.hoisted(() => ({
  refreshFinancialYearConfig: vi.fn(async () => 3),
}));
vi.mock("@/lib/financial-year-server", () => financialYear);

vi.mock("@/lib/xero-membership-sync", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-membership-sync");

  return {
    ...actual,
    checkMembershipStatus: mocks.checkMembershipStatus,
    refreshAllMembershipStatuses: mocks.refreshAllMembershipStatuses,
  };
});

// ALP-1396: what it decides is proved in its own suite; here, that it is asked, and when.
vi.mock("@/lib/subscription-void-cover-settle", () => ({ settleVoidedChargesOnInvoice: mocks.settleVoidedBills }));

vi.mock("@/lib/xero-subscription-invoice-match", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-subscription-invoice-match");

  return {
    ...actual,
    // #2109 FIX-3: the inbound reconciler resolves match options then gates on a
    // STRONG match. Both are mocked; the default (set in beforeEach) mirrors the
    // legacy account-203 / text detection, and the FIX-3 tests swap in the REAL
    // hasStrongSubscriptionInvoiceMatch with controlled options to exercise the
    // union-only gate.
    buildSubscriptionInvoiceMatchOptions: mocks.buildSubscriptionInvoiceMatchOptions,
    hasStrongSubscriptionInvoiceMatch: mocks.hasStrongSubscriptionInvoiceMatch,
  };
});

vi.mock("@/lib/xero-contact-cache", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-contact-cache");

  return {
    ...actual,
    refreshXeroContactCachesFromContact: mocks.refreshXeroContactCachesFromContact,
  };
});

vi.mock("@/lib/xero-bulk-contact-sync", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/lib/xero-bulk-contact-sync");

  return {
    ...actual,
    syncContactsFromXero: mocks.syncContactsFromXero,
  };
});

// INV-INT-039 (#4921): the stale-PROCESSING takeover has its own suite
// (xero-inbound-stale-event-takeover.test.ts) and a real-Postgres race. Here it
// is a seam: by default the worker finds nothing stale, so `inboundFindMany`
// mocks still feed the batch select. `vi.fn(impl)` keeps its default through
// `vi.resetAllMocks()`.
const staleTakeover = vi.hoisted(() => ({
  takeOverStaleProcessingXeroInboundEvents: vi.fn(async () => ({ takenOver: 0, lost: 0 })),
  takeOverStaleProcessingXeroInboundEvent: vi.fn(async () => true),
}));
vi.mock("@/lib/xero-inbound/stale-event-takeover", () => staleTakeover);

import {
  processStoredXeroInboundEvents,
  runXeroInboundReconciliationCycle,
  replayStoredXeroInboundEvent,
  XeroInboundReplayError,
} from "@/lib/xero-inbound-reconciliation";
import { runIncrementalInvoiceReconciliation } from "@/lib/xero-inbound/invoice";
import { documentNamedByLink } from "@/lib/xero-inbound/deleted-payment-links";
import { readPaymentLinkAmountCents } from "@/lib/xero-payment-link-metadata";
import { refundNoteSettlementOnRecord } from "@/lib/xero-refund-note-settlement";
import {
  sendAdminBankTransferSettlementFigureAlert,
  sendAdminPaymentFailureAlert,
  sendBookingCancelledEmail,
  sendBookingConfirmedEmail,
} from "@/lib/email";
import { deliverLodgeFullNotices, recordLodgeFullNoticesOwed } from "@/lib/lodge-full-cancellation-notices";
import logger from "@/lib/logger";
import type { LateCashNoteRefundDoubt } from "@/lib/late-cash-after-cancel-note";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { internetBankingLateCashCreditDescription } from "@/lib/internet-banking-late-cash-credit";

describe("processStoredXeroInboundEvents", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // #2262: sendBookingConfirmedEmail now RETURNS its send outcome so the
    // manual mark-paid path can report an honest receipt. This suite only cares
    // that it was called, so a benign "sent" stub keeps the mock type-correct.
    vi.mocked(sendBookingConfirmedEmail).mockResolvedValue({
      status: "sent",
    } as Awaited<ReturnType<typeof sendBookingConfirmedEmail>>);
    vi.mocked(sendBookingCancelledEmail).mockResolvedValue(undefined);
    vi.mocked(recordLodgeFullNoticesOwed).mockImplementation(async (_tx, cancellation) => ({ ...cancellation, cancelledAt: new Date(0), recorded: true }));
    // #3635: the alert returns `sendToAdmins`' result for once-only callers.
    vi.mocked(sendAdminPaymentFailureAlert).mockResolvedValue({
      deliveryAllowed: true,
      recipients: 1,
      sent: 1,
      queuedForRetry: 0,
      notDelivered: 0,
      failedBeforeLogged: 0,
    });
    mocks.checkCapacity.mockResolvedValue({ available: true });
    mocks.processWaitlist.mockResolvedValue(undefined);
    // #3979: no transaction rows and no applied credit unless a case says so.
    mocks.txPaymentTransactionFindMany.mockResolvedValue([]);
    mocks.txBookingModificationFindMany.mockResolvedValue([]);
    mocks.txLinkFindMany.mockResolvedValue([]);
    mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: null } });
    mocks.manualRefundTaskFindMany.mockResolvedValue([]);
    mocks.paymentTransactionFindMany.mockResolvedValue([]);
    mocks.txBookingEventFindFirst.mockResolvedValue(null);
    mocks.txBookingEventCreate.mockImplementation(async () => ({ id: "marker-3979" }));
    mocks.bookingEventUpdate.mockResolvedValue({});
    // #3979: the refunded-total repair's claim on what it read; the data it
    // writes is asserted through `paymentUpdate`, its guard in
    // xero-credit-note-repairs.test.ts.
    mocks.paymentUpdateMany.mockImplementation(async (args: { where: { id?: string }; data: unknown }) => {
      if (args.where.id) await mocks.paymentUpdate({ where: { id: args.where.id }, data: args.data });
      return { count: 1 };
    });
    mocks.txLinkFindFirst.mockResolvedValue(null);
    mocks.txOperationFindFirst.mockResolvedValue(null);
    mocks.txOperationFindMany.mockResolvedValue([]);
    mocks.memberCreditNoteAllocationAggregate.mockResolvedValue({
      _sum: { amountCents: 0 },
    });
    mocks.memberCreditNoteAllocationFindMany.mockResolvedValue([]);
    mocks.memberCreditNoteAllocationFindFirst.mockResolvedValue(null);
    mocks.appCashPaymentFindMany.mockResolvedValue([]);
    mocks.appCashSliceFindMany.mockResolvedValue([]);
    mocks.inboundUpdateMany.mockResolvedValue({ count: 1 });
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.xeroSyncCursorFindUnique.mockResolvedValue(null);
    mocks.lodgeFindFirst.mockResolvedValue({ id: "lodge-1" });
    mocks.refreshXeroContactCachesFromContact.mockResolvedValue({
      cachedContact: {
        contactId: "contact_1",
        name: "Contact One",
        firstName: "Contact",
        lastName: "One",
        emailAddress: "contact@example.com",
        companyNumber: null,
        contactStatus: "ACTIVE",
        phoneCountryCode: "64",
        phoneAreaCode: "27",
        phoneNumber: "1234567",
        streetAddressLine1: "1 Alpine Way",
        streetAddressLine2: null,
        streetCity: "Wanaka",
        streetRegion: "Otago",
        streetPostalCode: "9305",
        streetCountry: "NZ",
        postalAddressLine1: "PO Box 1",
        postalAddressLine2: null,
        postalCity: "Wanaka",
        postalRegion: "Otago",
        postalPostalCode: "9343",
        postalCountry: "NZ",
      },
      groupMemberships: {
        contactId: "contact_1",
        observed: true,
        contactGroupsSeen: 1,
        membershipsAdded: 1,
        membershipsRemoved: 0,
        groupsTouched: 1,
      },
    });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        $executeRaw: mocks.txExecuteRaw,
        $queryRaw: mocks.txExecuteRaw,
        lodge: {
          findFirst: mocks.lodgeFindFirst,
        },
        processedWebhookEvent: {
          deleteMany: mocks.processedDeleteMany,
        },
        xeroInboundEvent: {
          update: mocks.inboundUpdate,
        },
        payment: {
          // #5685: no bank transfer on the allocated invoices, so a note's writes decide nobody and the recount does.
          findMany: async () => [],
          findFirst: async ({ where }: { where: { id: string } }) => ({ id: where.id }),
          findUnique: mocks.paymentFindUnique,
          update: mocks.paymentUpdate,
        },
        paymentTransaction: {
          updateMany: mocks.paymentTransactionUpdateMany,
          create: mocks.paymentTransactionCreate,
          findMany: mocks.txPaymentTransactionFindMany,
        },
        bookingModification: {
          findMany: mocks.txBookingModificationFindMany,
        },
        bookingEvent: {
          findFirst: mocks.txBookingEventFindFirst,
          create: mocks.txBookingEventCreate,
        },
        xeroObjectLink: {
          findFirst: mocks.txLinkFindFirst,
          count: async ({ where }: { where: { OR: unknown[] } }) => where.OR.length,
          findMany: mocks.txLinkFindMany,
          // #4447: the allocation write reserves its row, locks it, and skips a
          // newer stamp before the mocked link funnel runs.
          findUnique: vi.fn(async () => null),
          createMany: vi.fn(async () => ({ count: 0 })),
        },
        // #3581: the paid-invoice path now posts its receipt to the booking
        // ledger inside this transaction.
        bookingLedgerLine: {
          findMany: async () => [],
          createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
            mocks.ledgerWrites.push(...data);
            return { count: data.length };
          },
        },
        booking: {
          // ALP-1294: a live booking, so the applied-credit repair reads its credit as not settled by a cancel.
          findUnique: async () => ({ status: "CONFIRMED", payment: null }),
          update: mocks.bookingUpdate,
          updateMany: mocks.bookingUpdateMany,
        },
        memberCredit: {
          findFirst: mocks.memberCreditFindFirst,
          findMany: mocks.memberCreditFindMany,
          findUnique: mocks.memberCreditFindUnique,
          create: mocks.memberCreditCreate,
          update: mocks.memberCreditUpdate,
          updateMany: mocks.memberCreditUpdateMany,
          aggregate: mocks.memberCreditAggregate,
        },
        memberCreditNoteAllocation: {
          count: async () => 0,
          aggregate: mocks.memberCreditNoteAllocationAggregate,
        },
        // #5204: no overpayment slices on these bookings, so nothing beyond the note allocations is covered.
        memberCreditCashAllocation: { findMany: async () => [] },
        xeroSyncOperation: {
          findMany: mocks.txOperationFindMany,
        },
        organisation: {
          findFirst: mocks.organisationFindFirst,
        },
        member: {
          findUnique: mocks.memberFindUnique,
          update: mocks.memberUpdate,
        },
      })
    );
    mocks.getAccountMapping.mockResolvedValue("203");
    // #2109 FIX-3 defaults: options resolve to the single-code (off) set, and
    // the strong-match gate mirrors the legacy account-203 / text detection so
    // every existing invoice test keeps its behaviour.
    mocks.buildSubscriptionInvoiceMatchOptions.mockResolvedValue({
      accountCode: "203",
      itemCodes: [],
      primaryItemCode: null,
      textFallbackEnabled: true,
    });
    mocks.hasStrongSubscriptionInvoiceMatch.mockImplementation(
      (
        invoices: Array<{
          lineItems?: Array<{ accountCode?: string }>;
          reference?: string;
        }>,
      ) =>
        invoices.some(
          (invoice) =>
            invoice.lineItems?.some(
              (lineItem) => lineItem.accountCode === "203",
            ) ||
            (invoice.reference ?? "")
              .toLowerCase()
              .includes("annual member subscription"),
        ),
    );
    mocks.refreshAllMembershipStatuses.mockResolvedValue({
      seasonYear: 2026,
      cursorFrom: null,
      cursorTo: "2026-04-14T00:05:00.000Z",
      changedInvoices: 0,
      changedInvoiceIds: [],
      affectedMembers: 0,
      checked: 0,
      updated: 0,
      errors: 0,
      errorDetails: [],
    });
    mocks.withXeroRetry.mockImplementation(async (fn: () => Promise<unknown>) => fn());
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_1" });
    mocks.memberCreditAggregate.mockResolvedValue({
      _sum: {
        amountCents: 0,
      },
    });
    mocks.memberCreditCreate.mockImplementation(async ({ data }) => ({ ...data, id: "credit_1" }));
    mocks.memberCreditFindMany.mockResolvedValue([]);
    mocks.memberCreditCreateMany.mockResolvedValue({ count: 1 });
    mocks.memberCreditFindUnique.mockResolvedValue(null);
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.linkFindFirst.mockResolvedValue(null);
    mocks.memberCreditUpdate.mockResolvedValue({ id: "credit_1" });
    mocks.memberCreditUpdateMany.mockResolvedValue({ count: 0 });
    mocks.auditLogCreate.mockResolvedValue({});
    mocks.bookingFindMany.mockResolvedValue([]);
    mocks.bookingUpdate.mockResolvedValue({});
    mocks.bookingUpdateMany.mockResolvedValue({ count: 1 });
    mocks.bookingModificationFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.paymentFindUnique.mockResolvedValue(null);
    mocks.paymentUpdate.mockResolvedValue({});
    mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
    mocks.paymentTransactionCreate.mockResolvedValue({});
    mocks.memberCreditFindFirst.mockResolvedValue(null);
    mocks.reconcileBedAllocations.mockResolvedValue(undefined);
    mocks.acquireLodgeCapacityLock.mockResolvedValue(undefined);
    mocks.recordBookingEvent.mockResolvedValue(undefined);
    mocks.txExecuteRaw.mockResolvedValue(1);
    mocks.subscriptionFindMany.mockResolvedValue([]);
  });

  it("only automatically retries failed inbound events after the retry backoff window", async () => {
    mocks.inboundFindMany.mockResolvedValue([]);

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.inboundFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          OR: [
            { status: "RECEIVED" },
            {
              status: "FAILED",
              updatedAt: {
                lte: expect.any(Date),
              },
            },
          ],
        }),
      })
    );
  });

  it("marks duplicate inbound events as processed without re-running reconciliation", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_1",
        source: "webhook",
        eventCategory: "CONTACT",
        eventType: "UPDATE",
        resourceId: "contact_1",
        correlationKey: "corr_1",
        payload: {},
      },
    ]);
    mocks.processedCreate.mockRejectedValue({ code: "P2002" });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 0,
      skipped: 1,
    });

    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalled();
    expect(mocks.inboundUpdate).toHaveBeenCalledWith({
      where: { id: "evt_1" },
      data: expect.objectContaining({
        status: "PROCESSED",
      }),
    });
  });

  it("redacts sensitive error text when a stored inbound event fails", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_1",
        source: "webhook",
        eventCategory: "CONTACT",
        eventType: "UPDATE",
        resourceId: "contact_1",
        correlationKey: "corr_1",
        payload: {},
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_1" });
    mocks.startXeroSyncOperation.mockRejectedValue(
      new Error("Xero failed with client_secret=pi_123_secret_liveSecret")
    );

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 1,
      skipped: 0,
    });

    expect(mocks.inboundUpdate).toHaveBeenCalledWith({
      where: { id: "evt_1" },
      data: {
        status: "FAILED",
        errorMessage: "Xero failed with client_secret=[REDACTED]",
        processedAt: null,
      },
    });
    expect(mocks.processedDeleteMany).toHaveBeenCalledWith({
      where: {
        eventId: "corr_1",
        source: "xero",
      },
    });
  });

  it("reconciles linked contact events and backfills missing member fields", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_1",
        source: "webhook",
        eventCategory: "CONTACT",
        eventType: "UPDATE",
        resourceId: "contact_1",
        correlationKey: "corr_1",
        payload: { resourceId: "contact_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_1" });
    mocks.linkFindMany.mockResolvedValue([{ localId: "mem_1" }]);
    mocks.memberFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "mem_1",
          xeroContactId: null,
          dateOfBirth: null,
          phoneCountryCode: null,
          phoneAreaCode: null,
          phoneNumber: null,
          streetAddressLine1: null,
          postalAddressLine1: null,
          joinedDate: null,
        },
      ]);
    mocks.memberFindUnique.mockResolvedValue({
      id: "mem_1",
      email: "member@example.com",
      passwordHash: "not-deleted",
      xeroContactId: null,
      dateOfBirth: null,
      joinedDate: null,
      phoneNumber: null,
      streetAddressLine1: null,
      postalAddressLine1: null,
    });
    const accountingApi = {
      getContact: vi.fn().mockResolvedValue({
        body: {
          contacts: [
            {
              contactID: "contact_1",
              companyNumber: "01/02/2000",
              phones: [
                {
                  phoneType: "MOBILE",
                  phoneCountryCode: "64",
                  phoneAreaCode: "27",
                  phoneNumber: "1234567",
                },
              ],
              addresses: [
                {
                  addressType: "STREET",
                  addressLine1: "1 Alpine Way",
                  city: "Wanaka",
                  region: "Otago",
                  postalCode: "9305",
                  country: "NZ",
                },
                {
                  addressType: "POBOX",
                  addressLine1: "PO Box 1",
                  city: "Wanaka",
                  region: "Otago",
                  postalCode: "9343",
                  country: "NZ",
                },
              ],
            },
          ],
        },
      }),
      getInvoices: vi.fn().mockResolvedValue({
        body: {
          invoices: [{ date: "2024-04-10" }],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    const result = await processStoredXeroInboundEvents();
    expect(result).toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberUpdate).toHaveBeenCalledWith({
      where: { id: "mem_1" },
      data: expect.objectContaining({
        xeroContactId: "contact_1",
        phoneCountryCode: "64",
        phoneAreaCode: "27",
        phoneNumber: "1234567",
        streetAddressLine1: "1 Alpine Way",
        postalAddressLine1: "PO Box 1",
        joinedDate: new Date("2024-04-10"),
      }),
      select: { id: true },
    });
    expect(mocks.refreshXeroContactCachesFromContact).toHaveBeenCalledWith(
      expect.objectContaining({
        contactID: "contact_1",
      }),
      expect.any(Date)
    );
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "Member",
        localId: "mem_1",
        xeroObjectId: "contact_1",
        role: "CONTACT",
      }),
      expect.objectContaining({ store: expect.any(Object) }),
    );
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          contactGroupsSeen: 1,
          groupMembershipsAdded: 1,
          groupMembershipsRemoved: 0,
        }),
        xeroObjectType: "CONTACT",
        xeroObjectId: "contact_1",
      })
    );
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.contact.reconciled",
        subjectMemberId: "mem_1",
        entityType: "Member",
        entityId: "mem_1",
        category: "xero",
        metadata: expect.objectContaining({
          source: "xero-inbound-contact",
          xeroObjectId: "contact_1",
          changedFields: expect.arrayContaining([
            "xeroContactId",
            "phoneCountryCode",
            "streetAddressLine1",
            "joinedDate",
          ]),
        }),
      }),
    });
  });

  // #5259: the season an inbound invoice refreshes is placed with the club's
  // RESOLVED year-end, not a process cache that answers March until seeded.
  // 15 June 2026 is the 2026 season for a March or December year-end and the
  // 2025 season for a June one.
  it.each([
    [3, 2026],
    [6, 2025],
    [12, 2026],
  ])("refreshes the invoice's season under a year-end of month %i (season %i)", async (yearEndMonth, seasonYear) => {
    financialYear.refreshFinancialYearConfig.mockResolvedValue(yearEndMonth);
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_2",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_1",
        correlationKey: "corr_2",
        payload: { resourceId: "inv_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_2" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.memberFindMany.mockResolvedValue([{ id: "mem_1" }]);
    mocks.checkMembershipStatus.mockResolvedValue({
      status: "PAID",
      xeroInvoiceId: "inv_1",
    });
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getInvoice: vi.fn().mockResolvedValue({
            body: {
              invoices: [
                {
                  invoiceID: "inv_1",
                  invoiceNumber: "INV-001",
                  date: "2026-06-15",
                  contact: { contactID: "contact_1" },
                  lineItems: [{ accountCode: "203" }],
                },
              ],
            },
          }),
        },
      },
      tenantId: "tenant_1",
    });

    await processStoredXeroInboundEvents();

    expect(mocks.checkMembershipStatus).toHaveBeenCalledWith("mem_1", seasonYear, {
      yearEndMonth,
    });
  });

  it("reconciles invoice events into payment metadata and membership refresh", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_2",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_1",
        correlationKey: "corr_2",
        payload: { resourceId: "inv_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_2" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        {
          id: "pay_1",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_1",
          bookingId: "booking_1",
          booking: { memberId: "mem_1" },
        },
      ]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.memberFindMany.mockResolvedValue([{ id: "mem_1" }]);
    mocks.checkMembershipStatus.mockResolvedValue({
      status: "PAID",
      xeroInvoiceId: "inv_1",
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_1",
              invoiceNumber: "INV-001",
              date: "2026-04-10",
              contact: { contactID: "contact_1" },
              lineItems: [{ accountCode: "203" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    const result = await processStoredXeroInboundEvents();
    expect(result).toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: {
        xeroInvoiceId: "inv_1",
        xeroInvoiceNumber: "INV-001",
      },
    });
    // ALP-1396: last, so it reads the links and season rows this event left.
    expect(mocks.settleVoidedBills).toHaveBeenCalledExactlyOnceWith("inv_1");
    for (const earlier of [mocks.checkMembershipStatus, mocks.upsertXeroObjectLink]) {
      expect(mocks.settleVoidedBills.mock.invocationCallOrder[0]).toBeGreaterThan(earlier.mock.invocationCallOrder.at(-1)!);
    }
    expect(mocks.checkMembershipStatus).toHaveBeenCalledWith("mem_1", 2026, { yearEndMonth: 3 });
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "Payment",
        localId: "pay_1",
        xeroObjectId: "inv_1",
        role: "PRIMARY_INVOICE",
      })
    );
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.invoice.reconciled",
        subjectMemberId: "mem_1",
        entityType: "Payment",
        entityId: "pay_1",
        category: "xero",
        metadata: expect.objectContaining({
          source: "xero-inbound-invoice",
          xeroObjectId: "inv_1",
          invoiceNumber: "INV-001",
          matchedPayments: 1,
          updatedPayments: 1,
        }),
      }),
    });
  });

  it("retires the link of a payment deleted in Xero and keeps the hand-entered replacement active (#4531)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_4531_inv",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_1",
        correlationKey: "corr_4531_inv",
        payload: { resourceId: "inv_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_4531_inv" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        { localModel: "Payment", localId: "pay_1", xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE" },
      ])
      .mockResolvedValueOnce([
        {
          id: "link_deleted",
          localModel: "Payment",
          localId: "pay_1",
          role: "INVOICE_PAYMENT",
          xeroObjectType: "PAYMENT",
          active: true,
          xeroObjectId: "xpay_deleted",
          xeroObjectNumber: null,
          metadata: { invoiceId: "inv_1", amount: 120 },
        },
      ]);
    mocks.linkUpdateMany.mockResolvedValue({ count: 1 });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_1",
              invoiceNumber: "INV-001",
              status: "PAID",
              amountPaid: 120,
              payments: [{ paymentID: "xpay_replacement", amount: 120, status: "AUTHORISED" }],
            },
          ],
        },
      }),
      getPayment: vi.fn().mockResolvedValue({
        body: { payments: [{ paymentID: "xpay_deleted", status: "DELETED", invoice: { invoiceID: "inv_1" } }] },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({ xero: { accountingApi }, tenantId: "tenant_1" });

    const result = await processStoredXeroInboundEvents();

    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
    expect(accountingApi.getPayment).toHaveBeenCalledTimes(1);
    expect(accountingApi.getPayment).toHaveBeenCalledWith("tenant_1", "xpay_deleted");
    expect(mocks.linkUpdateMany).toHaveBeenCalledWith({
      where: {
        id: "link_deleted",
        xeroObjectType: "PAYMENT",
        active: true,
        metadata: { equals: { invoiceId: "inv_1", amount: 120 } },
      },
      data: { active: false, metadata: { invoiceId: "inv_1", amount: 120, status: "DELETED" } },
    });
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({ xeroObjectId: "xpay_replacement", role: "INVOICE_PAYMENT", active: true }),
    );
    expect(mocks.upsertXeroObjectLink).not.toHaveBeenCalledWith(expect.objectContaining({ xeroObjectId: "xpay_deleted" }));
  });

  it("writes a payment the invoice payload itself reports DELETED inactive (#4531)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_4531_listed",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_1",
        correlationKey: "corr_4531_listed",
        payload: { resourceId: "inv_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_4531_listed" });
    mocks.linkFindMany.mockResolvedValueOnce([
      { localModel: "Payment", localId: "pay_1", xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE" },
    ]);
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_1",
              invoiceNumber: "INV-001",
              status: "AUTHORISED",
              amountPaid: 0,
              payments: [{ paymentID: "xpay_listed_deleted", amount: 120, status: "DELETED" }],
            },
          ],
        },
      }),
      getPayment: vi.fn(),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({ xero: { accountingApi }, tenantId: "tenant_1" });

    expect(await processStoredXeroInboundEvents()).toMatchObject({ succeeded: 1, failed: 0 });
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({ xeroObjectId: "xpay_listed_deleted", role: "INVOICE_PAYMENT", active: false }),
    );
    expect(accountingApi.getPayment).not.toHaveBeenCalled();
  });

  // #2109 FIX-3: a member-less invoice matched ONLY via a union-only
  // fee-schedule code (no account-203, no primary/fallback code, no text match)
  // must NOT be treated as a subscription — so it writes no SUBSCRIPTION_INVOICE
  // audit rows and triggers no per-member checkMembershipStatus refresh. Uses
  // the REAL hasStrongSubscriptionInvoiceMatch with union options.
  it("does not treat a union-only inbound invoice as a subscription (no audit rows, no member refresh)", async () => {
    const { hasStrongSubscriptionInvoiceMatch } = (await vi.importActual("@/lib/xero-subscription-invoice-match")) as typeof import("@/lib/xero-subscription-invoice-match");
    mocks.hasStrongSubscriptionInvoiceMatch.mockImplementation(
      hasStrongSubscriptionInvoiceMatch,
    );
    mocks.buildSubscriptionInvoiceMatchOptions.mockResolvedValue({
      accountCode: "203",
      itemCodes: ["FULL-ADULT", "SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    });

    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_union",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_union",
        correlationKey: "corr_union",
        payload: { resourceId: "inv_union" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_union" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.memberFindMany.mockResolvedValue([]);
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_union",
              invoiceNumber: "INV-UNION",
              date: "2026-04-10",
              status: "AUTHORISED",
              reference: "Hut booking",
              contact: { contactID: "contact_1" },
              // Union-only: a shared fee-schedule/hut code, no account-203 or
              // primary/fallback code, no subscription text.
              lineItems: [{ accountCode: "200", itemCode: "FULL-ADULT" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.checkMembershipStatus).not.toHaveBeenCalled();
    expect(mocks.auditLogCreate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: "xero.subscription.reconciled" }),
      }),
    );
  });

  // #2109 FIX-3: an account-203 invoice IS a strong match, so it still writes the
  // SUBSCRIPTION_INVOICE audit link and refreshes the member as before.
  it("still treats an account-203 inbound invoice as a subscription (links + member refresh)", async () => {
    const { hasStrongSubscriptionInvoiceMatch } = (await vi.importActual("@/lib/xero-subscription-invoice-match")) as typeof import("@/lib/xero-subscription-invoice-match");
    mocks.hasStrongSubscriptionInvoiceMatch.mockImplementation(
      hasStrongSubscriptionInvoiceMatch,
    );
    mocks.buildSubscriptionInvoiceMatchOptions.mockResolvedValue({
      accountCode: "203",
      itemCodes: ["FULL-ADULT", "SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    });

    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_203",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_203",
        correlationKey: "corr_203",
        payload: { resourceId: "inv_203" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_203" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.memberFindMany.mockResolvedValue([{ id: "mem_1" }]);
    mocks.checkMembershipStatus.mockResolvedValue({
      status: "PAID",
      xeroInvoiceId: "inv_203",
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_203",
              invoiceNumber: "INV-203",
              date: "2026-04-10",
              status: "AUTHORISED",
              reference: "Renewal",
              contact: { contactID: "contact_1" },
              lineItems: [{ accountCode: "203" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.checkMembershipStatus).toHaveBeenCalledWith("mem_1", 2026, { yearEndMonth: 3 });
    expect(mocks.auditLogCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          action: "xero.subscription.reconciled",
          subjectMemberId: "mem_1",
          entityType: "Member",
          metadata: expect.objectContaining({ role: "SUBSCRIPTION_INVOICE" }),
        }),
      }),
    );
  });

  it("marks Internet Banking bookings paid when the linked Xero invoice is paid", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_1",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_1",
        correlationKey: "corr_ib_1",
        payload: { resourceId: "inv_ib_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_1" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        {
          id: "pay_ib_1",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_1",
          bookingId: "booking_ib_1",
          amountCents: 12345,
          status: "PENDING",
          source: "INTERNET_BANKING",
          reference: "BOOKING-ABC12345",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          booking: {
            id: "booking_ib_1",
            memberId: "mem_1",
            lodgeId: "lodge-1",
            checkIn: new Date("2026-07-10"),
            checkOut: new Date("2026-07-12"),
            status: "CONFIRMED",
            finalPriceCents: 12345,
            discountCents: 0,
            promoAdjustmentCents: 0,
            member: {
              email: "member@example.com",
              firstName: "Alice",
              lastName: "Smith",
            },
            guests: [{ id: "guest_1" }],
            promoRedemption: null,
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_1",
          bookingId: "booking_ib_1",
          booking: { memberId: "mem_1" },
        },
      ]);
    // The reconciliation now reloads the payment inside the finalization
    // transaction via tx.payment.findUnique. internetBankingHoldSlots:true
    // marks the booking as already holding its beds, so the paid path runs
    // straight through without a capacity re-check.
    mocks.ledgerWrites.length = 0;
    // #3581: the ledger's settlement sync reads this payment's rows after the
    // receipt write; answered with the row that write produced, so the new
    // call site is exercised rather than slipping through its error path.
    const ibPaymentRow = {
      id: "pay_ib_1",
      bookingId: "booking_ib_1",
      amountCents: 12345,
      status: "PENDING",
      source: "INTERNET_BANKING",
      reference: "BOOKING-ABC12345",
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
      internetBankingHoldSlots: true,
      booking: {
        id: "booking_ib_1",
        memberId: "mem_1",
        lodgeId: "lodge-1",
        checkIn: new Date("2026-07-10"),
        checkOut: new Date("2026-07-12"),
        status: "CONFIRMED",
        finalPriceCents: 12345,
        discountCents: 0,
        promoAdjustmentCents: 0,
        member: {
          email: "member@example.com",
          firstName: "Alice",
          lastName: "Smith",
        },
        guests: [{ id: "guest_1" }],
        promoRedemption: null,
      },
    };
    mocks.paymentFindUnique.mockImplementation(
      async (args?: { select?: Record<string, unknown> }) =>
        args?.select?.refunds && args?.select?.transactions
          ? {
              bookingId: "booking_ib_1",
              manuallyMarkedPaidAt: null,
              manuallyMarkedPaidByMemberId: null,
              booking: { lodgeId: "lodge-1" },
              transactions: [
                { id: "txn_ib_1", source: "INTERNET_BANKING", status: "SUCCEEDED", amountCents: 12345 },
              ],
              refunds: [],
            }
          : ibPaymentRow,
    );
    mocks.subscriptionFindMany.mockResolvedValue([]);
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_ib_1",
              invoiceNumber: "INV-IB-001",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              payments: [
                {
                  paymentID: "xpay_ib_1",
                  amount: 123.45,
                  invoiceNumber: "INV-IB-001",
                  status: "PAID",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // #4628: the PAID claim is the booking's confirmation, so its charge lines post too, under the same transaction.
    expect(confirmationLedger.postStoredBookingConfirmationLedgerLines).toHaveBeenCalledTimes(1);
    expect(confirmationLedger.postStoredBookingConfirmationLedgerLines.mock.calls[0]![1]).toBe("booking_ib_1");

    // #3581 (review of #3604): the paid bank transfer posts its receipt to the
    // booking ledger in this transaction. Before the fix, nothing did.
    expect(mocks.ledgerWrites).toContainEqual(
      expect.objectContaining({
        kind: "BANK_RECEIPT",
        settlementMethod: "INTERNET_BANKING",
        amountCents: 12345,
        postingKey: "capture:txn_ib_1",
      }),
    );

    expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith({
      where: {
        paymentId: "pay_ib_1",
        source: "INTERNET_BANKING",
        kind: "PRIMARY",
        // Refunded rows keep their refund bookkeeping on replays (#1357).
        status: { notIn: ["REFUNDED", "PARTIALLY_REFUNDED"] },
      },
      data: {
        status: "SUCCEEDED",
        xeroInvoiceId: "inv_ib_1",
        xeroInvoiceNumber: "INV-IB-001",
        reason: "xero_invoice_paid_cash",
      },
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_ib_1" },
      data: {
        status: "SUCCEEDED",
        xeroInvoiceId: "inv_ib_1",
        xeroInvoiceNumber: "INV-IB-001",
      },
    });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_1", status: "CONFIRMED" },
      data: {
        status: "PAID",
        draftExpiresAt: null,
      },
    });
    // The inbound path reads the payment four times: the lodge key only, then
    // (#3792) the full snapshot after the lodge key, then (#4217) its figures
    // again under the Payment row lock, then the capacity re-read.
    // The booking ledger's
    // settlement sync (#3581) adds its own two reads — the owner, then the
    // rows it posts from — which are counted separately so this still pins
    // what it always pinned.
    const ledgerSyncRead = (args: { select?: Record<string, unknown> } | undefined) =>
      Boolean(
        args?.select &&
          ((args.select.refunds && args.select.transactions) ||
            (Object.keys(args.select).length === 1 && args.select.bookingId)),
      );
    expect(
      mocks.paymentFindUnique.mock.calls.filter(([args]) => !ledgerSyncRead(args)),
    ).toHaveLength(4);
    expect(
      mocks.paymentFindUnique.mock.calls.filter(([args]) => ledgerSyncRead(args)),
    ).toHaveLength(2);
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledWith(
      expect.anything(),
      "lodge-1",
    );
    // The post-lock RE-READ is the inbound path's own second read, found by
    // what it is rather than by position: the ledger sync's two reads (#3581)
    // now sit between the first read and the lock, right after the receipt
    // row they post from — correct, since the receipt stands even if the
    // capacity check below cancels the booking.
    const ownReads = mocks.paymentFindUnique.mock.calls
      .map(([args], index) => ({ args, order: mocks.paymentFindUnique.mock.invocationCallOrder[index]! }))
      .filter(({ args }) => !ledgerSyncRead(args));
    const postLockReread = ownReads[3]!.order;
    // #4217 (Q2): the Payment row is locked after the full snapshot and before
    // the figures are read again, and the receipt is written only after both.
    const paymentRowLocks = mocks.txExecuteRaw.mock.calls
      .map(([strings], index) => ({
        sql: Array.isArray(strings) ? strings.join("?") : String(strings),
        order: mocks.txExecuteRaw.mock.invocationCallOrder[index]!,
      }))
      .filter(({ sql }) => sql.includes('FROM "Payment"') && sql.includes("FOR NO KEY UPDATE"));
    expect(paymentRowLocks).toHaveLength(1);
    expect(ownReads[1]!.order).toBeLessThan(paymentRowLocks[0]!.order);
    expect(paymentRowLocks[0]!.order).toBeLessThan(ownReads[2]!.order);
    expect(ownReads[2]!.args).toEqual({ where: { id: "pay_ib_1" } });
    expect(ownReads[2]!.order).toBeLessThan(mocks.paymentTransactionUpdateMany.mock.invocationCallOrder[0]!);
    // #3792: the owner the member key is taken on is read after the lodge key.
    expect(ownReads[0]!.order).toBeLessThan(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]);
    expect(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]).toBeLessThan(ownReads[1]!.order);
    expect(mocks.acquireLodgeCapacityLock.mock.invocationCallOrder[0]).toBeLessThan(postLockReread);
    expect(postLockReread).toBeLessThan(
      mocks.bookingUpdateMany.mock.invocationCallOrder.at(-1)!,
    );
    expect(mocks.bookingUpdateMany.mock.invocationCallOrder.at(-1)!).toBeLessThan(
      mocks.reconcileBedAllocations.mock.invocationCallOrder[0],
    );
    expect(mocks.reconcileBedAllocations.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.enqueueOwnHostingCoverage.mock.invocationCallOrder[0],
    );
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "booking.payment.confirmed",
        subjectMemberId: "mem_1",
        entityType: "Booking",
        entityId: "booking_ib_1",
        category: "payment",
        metadata: expect.objectContaining({
          paymentSource: "INTERNET_BANKING",
          xeroInvoiceId: "inv_ib_1",
          amountCents: 12345,
        }),
      }),
    });
    expect(sendBookingConfirmedEmail).toHaveBeenCalledWith(
      { bookingId: "booking_ib_1", recipientMemberId: "mem_1" },
      "member@example.com",
      "Alice",
      new Date("2026-07-10"),
      new Date("2026-07-12"),
      1,
      12345,
      CLUB_FORMAT_TEST,
      // Multi-lodge phase 8: the options now carry the booking's lodge so
      // the email renders that lodge's identity (undefined here because the
      // fixture booking has no lodgeId).
      { lodgeId: "lodge-1" }
    );
  });

  /**
   * #2265 (#2319 door 2). An invoice raised at the full price and then paid in
   * full by bank transfer cannot retroactively "apply" a stored credit election:
   * debiting the member's balance for money they have already sent as cash would
   * invent a charge, not honour a choice. So the settle clears the election and
   * says so — never a stale column on a settled booking, and never a silent one.
   *
   * Reachable through the blue/green drain (an old-colour switch-to-Internet-
   * Banking raises the full-price invoice without reading this column) and through
   * any future invoice-raising path that forgets to consume.
   */
  it("clears a stale credit election when an Internet Banking invoice settles, and reports it (#2265)", async () => {
    const bookingWithElection = {
      id: "booking_ib_1",
      memberId: "mem_1",
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      status: "PAYMENT_PENDING",
      finalPriceCents: 12345,
      discountCents: 0,
      promoAdjustmentCents: 0,
      creditElectionCents: 4500,
      member: {
        email: "member@example.com",
        firstName: "Alice",
        lastName: "Smith",
      },
      guests: [{ id: "guest_1" }],
      promoRedemption: null,
    };
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_election",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_election",
        correlationKey: "corr_ib_election",
        payload: { resourceId: "inv_ib_election" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_election" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        { id: "pay_ib_1", xeroInvoiceId: null, xeroInvoiceNumber: null },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_1",
          bookingId: "booking_ib_1",
          amountCents: 12345,
          status: "PENDING",
          source: "INTERNET_BANKING",
          reference: "BOOKING-ABC12345",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          booking: bookingWithElection,
        },
      ])
      .mockResolvedValueOnce([
        { id: "pay_ib_1", bookingId: "booking_ib_1", booking: { memberId: "mem_1" } },
      ]);
    // internetBankingHoldSlots keeps this on the already-holding path, so the
    // settle runs straight through to the PAID flip with no capacity re-check.
    mocks.paymentFindUnique.mockResolvedValue({
      id: "pay_ib_1",
      bookingId: "booking_ib_1",
      amountCents: 12345,
      status: "PENDING",
      source: "INTERNET_BANKING",
      reference: "BOOKING-ABC12345",
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
      internetBankingHoldSlots: true,
      booking: bookingWithElection,
    });
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getInvoice: vi.fn().mockResolvedValue({
            body: {
              invoices: [
                {
                  invoiceID: "inv_ib_election",
                  invoiceNumber: "INV-IB-ELECT",
                  date: "2026-07-01",
                  status: "PAID",
                  fullyPaidOnDate: "2026-07-02",
                  contact: { contactID: "contact_1" },
                  payments: [
                    {
                      paymentID: "xpay_ib_1",
                      amount: 123.45,
                      invoiceNumber: "INV-IB-ELECT",
                      status: "PAID",
                    },
                  ],
                  lineItems: [{ accountCode: "200" }],
                },
              ],
            },
          }),
        },
      },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({
      succeeded: 1,
      failed: 0,
    });

    // Guarded claim on the exact amount read: a consumer that got there first is
    // never clobbered.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_1", creditElectionCents: 4500 },
      data: { creditElectionCents: null },
    });
    // The booking still settles exactly as it did before — the PAID flip itself
    // is untouched by this change.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_1", status: "PAYMENT_PENDING" },
      data: { status: "PAID", draftExpiresAt: null },
    });
    // The member's note, and the officer's.
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "booking.credit_election.unapplied",
        entityId: "booking_ib_1",
        subjectMemberId: "mem_1",
        metadata: expect.objectContaining({
          creditElectionCents: 4500,
          // #2262 delta MED-2: the LIVE balance rides the row too, so nothing
          // downstream can quote the elected figure as still available. This
          // member's balance is the suite default of zero.
          availableCreditCents: 0,
          refundableCents: 0,
          xeroInvoiceId: "inv_ib_election",
        }),
      }),
    });
    expect(vi.mocked(sendAdminPaymentFailureAlert)).toHaveBeenCalledWith(
      expect.objectContaining({
        // Clamped: their balance is gone, so there is nothing to hand back.
        amountCents: 0,
        paymentIntentId: "inv_ib_election",
        errorMessage: expect.stringContaining("never debited"),
      }),
      CLUB_FORMAT_TEST,
    );
  });

  it("threads the provisional non-member child into the Internet-Banking split-parent confirmation email (#1942 FIX 4a)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_1",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_1",
        correlationKey: "corr_ib_1",
        payload: { resourceId: "inv_ib_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_1" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        { id: "pay_ib_1", xeroInvoiceId: null, xeroInvoiceNumber: null },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_1",
          bookingId: "booking_ib_1",
          amountCents: 12345,
          status: "PENDING",
          source: "INTERNET_BANKING",
          reference: "BOOKING-ABC12345",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          booking: {
            id: "booking_ib_1",
            memberId: "mem_1",
            checkIn: new Date("2026-07-10"),
            checkOut: new Date("2026-07-12"),
            status: "PAYMENT_PENDING",
            finalPriceCents: 12345,
            discountCents: 0,
            promoAdjustmentCents: 0,
            member: {
              email: "member@example.com",
              firstName: "Alice",
              lastName: "Smith",
            },
            guests: [{ id: "guest_1" }],
            promoRedemption: null,
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_1",
          bookingId: "booking_ib_1",
          booking: { memberId: "mem_1" },
        },
      ]);
    mocks.paymentFindUnique.mockResolvedValue({
      id: "pay_ib_1",
      bookingId: "booking_ib_1",
      amountCents: 12345,
      status: "PENDING",
      source: "INTERNET_BANKING",
      reference: "BOOKING-ABC12345",
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
      internetBankingHoldSlots: true,
      booking: {
        id: "booking_ib_1",
        memberId: "mem_1",
        checkIn: new Date("2026-07-10"),
        checkOut: new Date("2026-07-12"),
        status: "PAYMENT_PENDING",
        finalPriceCents: 12345,
        discountCents: 0,
        promoAdjustmentCents: 0,
        member: {
          email: "member@example.com",
          firstName: "Alice",
          lastName: "Smith",
        },
        guests: [{ id: "guest_1" }],
        promoRedemption: null,
      },
    });
    mocks.subscriptionFindMany.mockResolvedValue([]);
    // This IB parent is a split parent: describe its provisional non-member
    // child so the confirmation email carries the provisional section.
    const holdUntil = new Date("2026-07-03T00:30:00.000Z");
    mocks.bookingFindFirst.mockResolvedValue({
      nonMemberHoldUntil: holdUntil,
      _count: { guests: 2 },
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_ib_1",
              invoiceNumber: "INV-IB-001",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              payments: [
                {
                  paymentID: "xpay_ib_1",
                  amount: 123.45,
                  invoiceNumber: "INV-IB-001",
                  status: "PAID",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(sendBookingConfirmedEmail).toHaveBeenCalledWith(
      { bookingId: "booking_ib_1", recipientMemberId: "mem_1" },
      "member@example.com",
      "Alice",
      new Date("2026-07-10"),
      new Date("2026-07-12"),
      1,
      12345,
      CLUB_FORMAT_TEST,
      expect.objectContaining({
        provisionalGuests: { guestCount: 2, holdUntil },
      }),
    );
  });

  function mockCapacityFailInboundEvent(
    params: {
      amountPaid?: number;
      invoicePayments?: unknown[];
      // #1771, ALP-1288: what makes the beds the booking's own, on the read
      // under the lodge lock. Left out, the booking holds none.
      keepsBeds?: { capacityOverriddenAt: Date } | { adminCapacityHoldAt: Date };
    } = {}
  ) {
    // Capture the exact transaction client the reconcile passes to its
    // callback so callers can prove the outbox enqueue committed atomically
    // with the local credit (same tx object), not via post-commit
    // fire-and-forget.
    const txRef: { current: unknown } = { current: null };
    mocks.transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          // #3581: the paid-invoice path posts its receipt to the booking ledger.
          bookingLedgerLine: {
            findMany: async () => [],
            createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
              mocks.ledgerWrites.push(...data);
              return { count: data.length };
            },
          },
          $executeRaw: mocks.txExecuteRaw,
          $queryRaw: mocks.txExecuteRaw,
          lodge: {
            findFirst: mocks.lodgeFindFirst,
          },
          processedWebhookEvent: {
            deleteMany: mocks.processedDeleteMany,
          },
          xeroInboundEvent: {
            update: mocks.inboundUpdate,
          },
          payment: {
            findUnique: mocks.paymentFindUnique,
            update: mocks.paymentUpdate,
          },
          paymentTransaction: {
            updateMany: mocks.paymentTransactionUpdateMany,
            create: mocks.paymentTransactionCreate,
            findMany: mocks.txPaymentTransactionFindMany,
          },
          booking: {
            update: mocks.bookingUpdate,
            updateMany: mocks.bookingUpdateMany,
          },
          memberCredit: {
            findFirst: mocks.memberCreditFindFirst,
            create: mocks.memberCreditCreate,
            aggregate: mocks.memberCreditAggregate,
            // #3792: read and written by the applied-credit restore.
            findMany: mocks.memberCreditFindMany,
            createMany: mocks.memberCreditCreateMany,
            // #5204: the restore then looks up its own row, to hand overpayment cents back with it.
            findUnique: async () => ({ id: "credit_restored_cap" }),
          },
          // #5204: this booking was paid with no overpayment-backed credit, so nothing is handed back.
          memberCreditCashAllocation: { findMany: async () => [] },
          // #3369: the durable record of money the system cannot move itself.
          manualRefundTask: {
            findFirst: mocks.manualRefundTaskFindFirst,
            create: mocks.manualRefundTaskCreate,
            findUnique: mocks.manualRefundTaskFindUnique,
            updateMany: mocks.manualRefundTaskUpdateMany,
          },
          // The in-tx enqueue reads its dedup lookups through this same client.
          xeroObjectLink: {
            findFirst: mocks.txLinkFindFirst,
            findMany: mocks.txLinkFindMany,
          },
          bookingModification: { findMany: mocks.txBookingModificationFindMany },
          bookingEvent: { findFirst: mocks.txBookingEventFindFirst, create: mocks.txBookingEventCreate },
          xeroSyncOperation: {
            findFirst: mocks.txOperationFindFirst,
            // ALP-1111: an organisation's late cash retires the clearing note still waiting to run.
            updateMany: async () => ({ count: 0 }),
          },
        };
        txRef.current = tx;
        return callback(tx);
      }
    );
    mocks.checkCapacity.mockResolvedValue({ available: false });

    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_cap",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_cap",
        correlationKey: "corr_ib_cap",
        payload: { resourceId: "inv_ib_cap" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_cap" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_cap",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        {
          id: "pay_ib_cap",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_cap",
          bookingId: "booking_ib_cap",
          amountCents: 12345,
          status: "PENDING",
          source: "INTERNET_BANKING",
          reference: "BOOKING-CAP12345",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          booking: {
            id: "booking_ib_cap",
            memberId: "mem_cap",
            checkIn: new Date("2026-07-10"),
            checkOut: new Date("2026-07-12"),
            status: "PAYMENT_PENDING",
            finalPriceCents: 12345,
            discountCents: 0,
            promoAdjustmentCents: 0,
            member: {
              email: "member@example.com",
              firstName: "Alice",
              lastName: "Smith",
            },
            lodgeId: "lodge_ib_cap",
            guests: [{ id: "guest_cap", nights: [] }],
            promoRedemption: null,
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_cap",
          bookingId: "booking_ib_cap",
          booking: { memberId: "mem_cap" },
        },
      ]);
    // Reloaded inside the finalization transaction. internetBankingHoldSlots is
    // false, so the reconcile re-checks capacity (mocked unavailable) and takes
    // the capacity-fail path.
    mocks.paymentFindUnique.mockResolvedValue({
      id: "pay_ib_cap",
      bookingId: "booking_ib_cap",
      amountCents: 12345,
      status: "PENDING",
      source: "INTERNET_BANKING",
      reference: "BOOKING-CAP12345",
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
      internetBankingHoldSlots: false,
      booking: {
        id: "booking_ib_cap",
        memberId: "mem_cap",
        lodgeId: "lodge_ib_cap",
        checkIn: new Date("2026-07-10"),
        checkOut: new Date("2026-07-12"),
        status: "PAYMENT_PENDING",
        finalPriceCents: 12345,
        discountCents: 0,
        promoAdjustmentCents: 0,
        capacityOverriddenAt: null,
        adminCapacityHoldAt: null,
        originBookingRequest: null,
        ...params.keepsBeds,
        guests: [{ id: "guest_cap", nights: [] }],
        member: {
          email: "member@example.com",
          firstName: "Alice",
          lastName: "Smith",
        },
        promoRedemption: null,
      },
    });
    mocks.memberCreditFindFirst.mockResolvedValue(null);
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_account_credit_cap" });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_ib_cap",
              invoiceNumber: "INV-IB-CAP",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              ...(params.amountPaid !== undefined
                ? { amountPaid: params.amountPaid }
                : {}),
              payments: params.invoicePayments ?? [
                {
                  paymentID: "xpay_ib_cap",
                  amount: 123.45,
                  invoiceNumber: "INV-IB-CAP",
                  status: "PAID",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    return txRef;
  }

  it("#4685: a replayed late-capacity arm mints nothing and names the credit it found to the account-credit note's row", async () => {
    mockCapacityFailInboundEvent();
    mocks.memberCreditFindFirst.mockResolvedValue({ id: "credit_existing" });

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        localId: "pay_ib_cap",
        requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 12345, memberCreditId: "credit_existing" },
      })
    );
  });

  it("enqueues the offsetting Xero account-credit note inside the reconcile transaction when a late Internet Banking payment lands after capacity is gone", async () => {
    const txRef = mockCapacityFailInboundEvent();

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // The booking was cancelled and the offsetting local credit was created in
    // the same transaction.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_cap", status: "PAYMENT_PENDING" },
      data: {
        status: "CANCELLED",
        draftExpiresAt: null,
      },
    });
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        memberId: "mem_cap",
        amountCents: 12345,
        type: "CANCELLATION_REFUND",
        sourceBookingId: "booking_ib_cap",
      }),
    });
    // #3599: the minted credit reaches the ledger, for its booking, in the same transaction.
    expect(syncCredits).toHaveBeenCalledWith({ bookingId: "booking_ib_cap", store: txRef.current });

    // The account-credit note outbox operation was queued through the SAME
    // transaction client (store === the captured tx), proving it commits
    // atomically with the credit rather than post-commit fire-and-forget.
    expect(txRef.current).not.toBeNull();
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        direction: "OUTBOUND",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: "pay_ib_cap",
        // #4685: the row names the credit this arm minted, for its note's stamp.
        requestPayload: {
          queueType: "ACCOUNT_CREDIT_NOTE",
          refundAmountCents: 12345,
          memberCreditId: "credit_1",
        },
        store: txRef.current,
      })
    );
    // The enqueue's dedup lookups went through the transaction client.
    expect(mocks.txLinkFindFirst).toHaveBeenCalledTimes(1);
    // #3792: plus the applied-credit deallocation fence the cancel reads first.
    expect(mocks.txOperationFindFirst).toHaveBeenCalledTimes(2);
    // Not the paid path.
    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
    // #3611: the cancel posts its ledger reversals in its own claim, keeping nothing.
    expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking_ib_cap", keptCents: 0, site: "xero-inbound:late-capacity-cancel" }),
    );
  });

  // #3792: the issue's worked example. $80 of account credit applied, a $120
  // (here $123.45) Internet Banking payment arriving after capacity is gone: the
  // cash is minted as credit AND the applied $80 is restored, in full, by the
  // same helper the settle's capacity void uses, before the cancellation posts.
  it("restores the booking's applied account credit in full when a late Internet Banking payment lands after capacity is gone (#3792)", async () => {
    const txRef = mockCapacityFailInboundEvent();
    mocks.memberCreditFindMany.mockResolvedValue([
      { id: "credit_applied_cap", memberId: "mem_cap", type: "BOOKING_APPLIED", amountCents: -8000, appliedToBookingId: "booking_ib_cap" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.memberCreditCreateMany).toHaveBeenCalledTimes(1);
    expect(mocks.memberCreditCreateMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({
          memberId: "mem_cap",
          amountCents: 8000,
          type: "CANCELLATION_REFUND",
          sourceBookingId: "booking_ib_cap",
          restoredFromBookingId: "booking_ib_cap",
        }),
      ],
      skipDuplicates: true,
    });
    // The cash is still minted, unchanged.
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ memberId: "mem_cap", amountCents: 12345, type: "CANCELLATION_REFUND" }),
    });
    // The restore posts its ledger line in the cancel's own transaction, and
    // lands before the cancellation's lines, as at the settle's capacity void.
    expect(syncCredits).toHaveBeenCalledWith({ bookingId: "booking_ib_cap", store: txRef.current });
    expect(mocks.memberCreditCreateMany.mock.invocationCallOrder[0]).toBeLessThan(
      cancellationLedger.postCancellationLedgerLines.mock.invocationCallOrder[0],
    );
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking_ib_cap", type: "CREDITED", amountCents: 8000 }),
    );
    // ALP-1376: both notices are owed in the cancel's own transaction, naming the restored credit too, and
    // delivered after it. Nothing is left to check, so no "Payment Failed" alert goes.
    const cancellation = { bookingId: "booking_ib_cap", figures: { method: "credit", refundCents: 12345, checkCents: 0, creditRestoredCents: 8000 } };
    expect(recordLodgeFullNoticesOwed).toHaveBeenCalledExactlyOnceWith(txRef.current, cancellation);
    expect(deliverLodgeFullNotices).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(cancellation), expect.anything());
    expect(sendBookingCancelledEmail).not.toHaveBeenCalled();
    expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
  });

  // #3792: the restore runs under the per-member credit-ledger lock, taken
  // third (global -> lodge -> member), and behind the deallocation fence.
  it("takes the member credit-ledger lock before the restore on the late capacity cancel (#3792)", async () => {
    mockCapacityFailInboundEvent();
    mocks.memberCreditFindMany.mockResolvedValue([
      { id: "credit_applied_cap", memberId: "mem_cap", type: "BOOKING_APPLIED", amountCents: -8000, appliedToBookingId: "booking_ib_cap" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    const memberLockCall = mocks.txExecuteRaw.mock.calls.findIndex(([strings, ...values]) =>
      rawValues(strings, ...values).includes("member-credit-ledger") && rawValues(strings, ...values).includes("mem_cap"),
    );
    expect(memberLockCall).toBeGreaterThanOrEqual(0);
    expect(mocks.txExecuteRaw.mock.invocationCallOrder[memberLockCall]).toBeLessThan(
      mocks.memberCreditCreateMany.mock.invocationCallOrder[0],
    );
  });

  // #4909: the cancel gives back the booking's promo uses in the same
  // transaction, after its guarded claim and every advisory key it holds.
  it("releases the booking's promo uses inside the late capacity cancel transaction (#4909)", async () => {
    const txRef = mockCapacityFailInboundEvent();
    mocks.memberCreditFindMany.mockResolvedValue([
      { id: "credit_applied_cap", memberId: "mem_cap", type: "BOOKING_APPLIED", amountCents: -8000, appliedToBookingId: "booking_ib_cap" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.releaseBookingPromoRedemptions.mock.calls).toEqual([[txRef.current, "booking_ib_cap"]]);
    const cancelClaim = mocks.bookingUpdateMany.mock.calls.findIndex((call: unknown[]) =>
      (call[0] as { data?: { status?: string } }).data?.status === "CANCELLED",
    );
    const memberLockCall = mocks.txExecuteRaw.mock.calls.findIndex(([strings, ...values]) =>
      rawValues(strings, ...values).includes("member-credit-ledger") && rawValues(strings, ...values).includes("mem_cap"),
    );
    const released = mocks.releaseBookingPromoRedemptions.mock.invocationCallOrder[0];
    expect(mocks.bookingUpdateMany.mock.invocationCallOrder[cancelClaim]).toBeLessThan(released);
    expect(mocks.txExecuteRaw.mock.invocationCallOrder[memberLockCall]).toBeLessThan(released);
  });

  it("releases no promo use when the late capacity cancel loses its claim (#4909)", async () => {
    mockCapacityFailInboundEvent();
    mocks.bookingUpdateMany.mockImplementation(async (args: { data?: { status?: string } }) =>
      ({ count: args.data?.status === "CANCELLED" ? 0 : 1 }),
    );

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 0, failed: 1 });

    expect(mocks.releaseBookingPromoRedemptions).not.toHaveBeenCalled();
  });

  it("refuses the late capacity cancel while an applied-credit deallocation has not converged, so the event retries (#3792)", async () => {
    mockCapacityFailInboundEvent();
    mocks.txOperationFindFirst.mockImplementation(async (args?: { where?: { queueType?: string } }) =>
      args?.where?.queueType === "APPLIED_CREDIT_DEALLOCATION" ? { id: "dealloc-1", status: "FAILED" } : null,
    );

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 0, failed: 1 });

    expect(mocks.bookingUpdateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ status: "CANCELLED" }) }),
    );
    expect(mocks.memberCreditCreateMany).not.toHaveBeenCalled();
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(sendBookingCancelledEmail).not.toHaveBeenCalled();
  });

  it("restores and credits nothing on an organisation-owned booking: its cash is owed back by one hand-back task (#3792, #3369, ALP-1111)", async () => {
    mockCapacityFailInboundEvent();
    mocks.manualRefundTaskCreate.mockResolvedValueOnce({ id: "hand-back-cap" });
    const memberOwned = await mocks.paymentFindUnique();
    mocks.paymentFindUnique.mockResolvedValue({
      ...memberOwned,
      booking: { ...memberOwned.booking, memberId: null, member: null, organisationId: "org_cap", organisation: { name: "Cap School", email: "office@example.com" } },
    });
    mocks.memberCreditFindMany.mockResolvedValue([
      { id: "credit_applied_cap", memberId: "mem_cap", type: "BOOKING_APPLIED", amountCents: -8000, appliedToBookingId: "booking_ib_cap" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.memberCreditCreateMany).not.toHaveBeenCalled();
    expect(cancellationLedger.postCancellationLedgerLines).toHaveBeenCalledTimes(1);
    // ALP-1068: this settle cancelled the booking, so it folds, keeping the cash to be returned free.
    expect(handBackFold.foldCorrectionBesideHandBack).toHaveBeenCalledExactlyOnceWith(expect.anything(), { paymentId: "pay_ib_cap", handBackCents: 12345 });
    // ALP-1111: the same task and refund debt as cash for a booking already cancelled, and no credit said, queued or counted.
    // The figures and the replay: `organisation-late-capacity-hand-back.realdb.test.ts`.
    expect(mocks.manualRefundTaskCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ bookingId: "booking_ib_cap", paymentId: "pay_ib_cap", amountCents: 12345, raisedAmountCents: 12345, kind: "CANCELLED_BOOKING_HAND_BACK" }),
      select: { id: true },
    });
    expect(receiptDoors.postHandBackObligation).toHaveBeenCalledExactlyOnceWith(expect.anything(), expect.anything(), {
      bookingId: "booking_ib_cap", taskId: "hand-back-cap", amountCents: 12345, origin: "XERO", debtorRead: "plain",
    });
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    // Only the event's own inbound record: no account-credit note.
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ direction: "INBOUND" }));
    expect(mocks.recordBookingEvent).not.toHaveBeenCalledWith(expect.objectContaining({ type: "CREDITED" }));
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ amountCents: 12345, memberName: "Cap School", errorMessage: expect.stringContaining("manual refund task has been raised") }),
      CLUB_FORMAT_TEST,
    );
  });

  it("restores nothing on a cash-only booking: the late capacity cancel mints the cash and writes no restore row (#3792)", async () => {
    mockCapacityFailInboundEvent();

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.memberCreditCreateMany).not.toHaveBeenCalled();
    expect(mocks.memberCreditCreate).toHaveBeenCalledTimes(1);
    expect(mocks.recordBookingEvent).not.toHaveBeenCalledWith(
      expect.objectContaining({ type: "CREDITED", amountCents: 8000 }),
    );
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "CREDITED", amountCents: 12345 }),
    );
  });

  // #1771, ALP-1288 — a bank transfer arriving on a full lodge pays for a
  // booking whose beds are already its own. The test before this one is the same
  // transfer with no beds held: cancelled, and the money credited.
  it.each([
    ["an officer let in over capacity", { capacityOverriddenAt: new Date("2026-06-01") }],
    ["whose beds an officer is holding", { adminCapacityHoldAt: new Date("2026-06-01") }],
  ])("settles a bank transfer on a full lodge for a booking %s", async (_which, keepsBeds) => {
    mockCapacityFailInboundEvent({ keepsBeds });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // Settled, not cancelled.
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_cap", status: "PAYMENT_PENDING" },
      data: { status: "PAID", draftExpiresAt: null },
    });
    expect(mocks.bookingUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "CANCELLED" }),
      })
    );
    // No offsetting credit note is minted or enqueued.
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(mocks.startXeroSyncOperation).not.toHaveBeenCalledWith(
      expect.objectContaining({ entityType: "CREDIT_NOTE" })
    );
  });

  it("takes BOTH the global lock(1) and the booking's per-lodge lock before the capacity claim (H2)", async () => {
    // The PAYMENT_PENDING (no hold slots) reconcile is a net-new capacity claim
    // (available -> PAID, unavailable -> CANCELLED + credit). It must keep the
    // global pg_advisory_xact_lock(1) that sequences IB webhook processing AND
    // additionally serialise on the booking's per-lodge lock, or per-lodge
    // booking creators (who no longer contend on lock(1)) race the claim.
    mockCapacityFailInboundEvent();

    await processStoredXeroInboundEvents();

    // We are on the capacity-claim branch (booking cancelled, credit minted).
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_cap", status: "PAYMENT_PENDING" },
      data: { status: "CANCELLED", draftExpiresAt: null },
    });

    const sqlOf = ([strings]: readonly [TemplateStringsArray, ...unknown[]]) => strings.join("?");
    // Global webhook-sequencing lock still taken (composition preserved).
    expect(
      mocks.txExecuteRaw.mock.calls.some((call) => sqlOf(call).includes("pg_advisory_xact_lock(1)"))
    ).toBe(true);
    // ...AND the per-lodge capacity lock keyed to the booking's lodge.
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledWith(
      expect.anything(),
      "lodge_ib_cap",
    );
  });

  // #1587: an unheld PAYMENT_PENDING reconcile takes the booking's lodge lock
  // and re-reads the booking before the capacity claim (the H2 fix). This helper
  // drives the exact interleaving the fix guards: the PRE-lock read (full member
  // include) still shows PAYMENT_PENDING, but the POST-lodge-lock read (guests-
  // only include) shows a status a concurrent actor set inside the lock wait
  // window. Distinguishing the two reads by include shape lets the post-lock
  // snapshot differ from the pre-lock one.
  function mockPostLockReconcileEvent(params: {
    lockedBookingStatus: "CANCELLED" | "PAYMENT_PENDING";
    capacityAvailable: boolean;
    /**
     * #3369: who owns the booking. An ORGANISATION has no member account, so
     * the credit-mint arm cannot mint and raises a manual hand-back task
     * instead. Default is the member the rest of this file assumes.
     */
    owner?: "member" | "organisation";
  }) {
    const organisationOwned = params.owner === "organisation";
    const txOperationUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          // #3581: the paid-invoice path posts its receipt to the booking ledger.
          bookingLedgerLine: {
            findMany: async () => [],
            createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
              mocks.ledgerWrites.push(...data);
              return { count: data.length };
            },
          },
          $executeRaw: mocks.txExecuteRaw,
          $queryRaw: mocks.txExecuteRaw,
          lodge: { findFirst: mocks.lodgeFindFirst },
          processedWebhookEvent: { deleteMany: mocks.processedDeleteMany },
          xeroInboundEvent: { update: mocks.inboundUpdate },
          payment: {
            findUnique: mocks.paymentFindUnique,
            update: mocks.paymentUpdate,
          },
          paymentTransaction: {
            updateMany: mocks.paymentTransactionUpdateMany,
            findFirst: vi.fn().mockResolvedValue({ id: "ptx_primary" }),
            create: mocks.paymentTransactionCreate,
            // #3638: no card PRIMARY row, so no second instrument.
            findMany: vi.fn().mockResolvedValue([]),
          },
          // #3638: the cancelled case reads this invoice's conflict marker.
          bookingEvent: { findFirst: vi.fn().mockResolvedValue(null), create: mocks.txBookingEventCreate },
          booking: {
            update: mocks.bookingUpdate,
            updateMany: mocks.bookingUpdateMany,
          },
          memberCredit: {
            findFirst: mocks.memberCreditFindFirst,
            create: mocks.memberCreditCreate,
            aggregate: mocks.memberCreditAggregate,
          },
          // #3369: the durable record of money the system cannot move itself.
          manualRefundTask: {
            findFirst: mocks.manualRefundTaskFindFirst,
            create: mocks.manualRefundTaskCreate,
            findUnique: mocks.manualRefundTaskFindUnique,
            updateMany: mocks.manualRefundTaskUpdateMany,
          },
          xeroObjectLink: { findFirst: mocks.txLinkFindFirst, findMany: mocks.txLinkFindMany },
          bookingModification: { findMany: mocks.txBookingModificationFindMany },
          xeroSyncOperation: {
            findFirst: mocks.txOperationFindFirst,
            updateMany: txOperationUpdateMany,
          },
        };
        return callback(tx);
      }
    );
    mocks.checkCapacity.mockResolvedValue({ available: params.capacityAvailable });

    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_pl",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_pl",
        correlationKey: "corr_ib_pl",
        payload: { resourceId: "inv_ib_pl" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_pl" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_pl",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);

    // Pre-lock snapshot: still PAYMENT_PENDING and holding no beds, so the
    // reconcile enters the lodge-lock / re-read block. Full member/guest graph,
    // and it is the object routed into the credit-mint arm (payment status
    // PENDING => the arm's paymentNeverSettled guard mints).
    const freshPreLock = {
      id: "pay_ib_pl",
      bookingId: "booking_ib_pl",
      amountCents: 12345,
      status: "PENDING",
      source: "INTERNET_BANKING",
      reference: "BOOKING-PL123456",
      xeroInvoiceId: null,
      xeroInvoiceNumber: null,
      internetBankingHoldSlots: false,
      xeroRefundCreditNoteId: null,
      booking: {
        id: "booking_ib_pl",
        memberId: organisationOwned ? null : "mem_pl",
        organisationId: organisationOwned ? "org_pl" : null,
        lodgeId: "lodge_ib_pl",
        checkIn: new Date("2026-07-10"),
        checkOut: new Date("2026-07-12"),
        status: "PAYMENT_PENDING",
        finalPriceCents: 12345,
        discountCents: 0,
        promoAdjustmentCents: 0,
        guests: [{ id: "guest_pl", nights: [] }],
        member: organisationOwned
          ? null
          : {
              email: "member@example.com",
              firstName: "Alice",
              lastName: "Smith",
            },
        organisation: organisationOwned
          ? { name: "Tokoroa Primary School", email: "office@tps.test" }
          : null,
        promoRedemption: null,
      },
    };
    // Post-lock snapshot: what the reconcile sees AFTER taking the lodge lock.
    // The guests-only include (no member) is how the mock distinguishes it from
    // the pre-lock read.
    const lockedPostLock = {
      ...freshPreLock,
      booking: {
        ...freshPreLock.booking,
        status: params.lockedBookingStatus,
      },
    };

    mocks.paymentFindMany
      .mockResolvedValueOnce([
        { id: "pay_ib_pl", xeroInvoiceId: null, xeroInvoiceNumber: null },
      ])
      .mockResolvedValueOnce([freshPreLock])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_pl",
          bookingId: "booking_ib_pl",
          booking: { memberId: organisationOwned ? null : "mem_pl" },
        },
      ]);

    // The reconcile loop reads the payment twice inside its transaction: once
    // under the global lock and once after adding the lodge lock.
    let paymentReadCount = 0;
    mocks.paymentFindUnique.mockImplementation(() =>
      Promise.resolve(paymentReadCount++ === 0 ? freshPreLock : lockedPostLock),
    );

    mocks.memberCreditFindFirst.mockResolvedValue(null);
    mocks.manualRefundTaskFindFirst.mockResolvedValue(null);
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_account_credit_pl" });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_ib_pl",
              invoiceNumber: "INV-IB-PL",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              payments: [
                {
                  paymentID: "xpay_ib_pl",
                  amount: 123.45,
                  invoiceNumber: "INV-IB-PL",
                  status: "PAID",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });
    return { txOperationUpdateMany };
  }

  it("routes a booking cancelled inside the lodge-lock window into the credit-mint arm instead of resurrecting it to PAID (#1587)", async () => {
    mockPostLockReconcileEvent({
      lockedBookingStatus: "CANCELLED",
      capacityAvailable: true,
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // We reached the post-lock position: the booking's per-lodge lock was taken
    // and the re-read ran BEFORE the interception.
    expect(mocks.acquireLodgeCapacityLock).toHaveBeenCalledWith(
      expect.anything(),
      "lodge_ib_pl",
    );

    // The load-bearing assertion: NO status write at all — the booking is never
    // flipped to PAID (no phantom capacity claim) and the arm never touches
    // booking.update. The interception fired before the capacity gate.
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.checkCapacity).not.toHaveBeenCalled();

    // The cash was routed into the already-cancelled credit-mint arm: the
    // member keeps their money as account credit, keyed on the cancelled-booking
    // description this pipeline dedups against.
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: {
        memberId: "mem_pl",
        amountCents: 12345,
        type: "CANCELLATION_REFUND",
        description:
          "Internet Banking payment credit for cancelled booking booking_",
        sourceBookingId: "booking_ib_pl",
      },
    });
    expect(syncCredits).toHaveBeenCalledWith({ bookingId: "booking_ib_pl", store: expect.anything() });
    expect(sendBookingCancelledEmail).toHaveBeenCalledWith(
      { bookingId: "booking_ib_pl", recipientMemberId: "mem_pl" },
      "member@example.com",
      "Alice",
      expect.any(Date),
      expect.any(Date),
      12345,
      CLUB_FORMAT_TEST,
      "credit",
      0,
      "lodge_ib_pl"
    );
    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
  });

  it("raises a manual hand-back task when the cancelled booking belongs to a school (#3369)", async () => {
    // A school paid by internet banking for a booking the club had already
    // cancelled. There is no member account to hold the money as credit — an
    // organisation has none, and the invented school member's was unspendable
    // because that row could not sign in. The first cut of stage 4 answered
    // that with a `logger.warn` whose comment claimed it gave the club "a
    // visible, actionable line": no task, nothing on the stuck-state dashboard,
    // and a caller that treats the outcome as ordinary. The money became a log
    // line.
    const { txOperationUpdateMany } = mockPostLockReconcileEvent({
      lockedBookingStatus: "CANCELLED",
      capacityAvailable: true,
      owner: "organisation",
    });
    mocks.manualRefundTaskCreate.mockResolvedValueOnce({ id: "hand-back-school" });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // No credit, because there is no account to mint into.
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    // #3535: cash arrived, so a pending clearing note is retired here too, as
    // in the member arm.
    expect(txOperationUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        localModel: "Booking",
        localId: "booking_ib_pl",
        status: "PENDING",
        queueType: "MODIFICATION_CREDIT_NOTE",
      }),
      data: { status: "CANCELLED" },
    });

    // The money is carried by a durable record on the payments board instead,
    // sized at the invoice's quantified cash rather than the payment's face
    // amount, and fixed at creation like every other hand-back.
    expect(mocks.manualRefundTaskCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        bookingId: "booking_ib_pl",
        paymentId: "pay_ib_pl",
        amountCents: 12345,
        raisedAmountCents: 12345,
        kind: "CANCELLED_BOOKING_HAND_BACK",
      }),
      select: { id: true },
    });
    // #4516 (M4d): and its refund debt posts with it, under this delivery's lock(1).
    expect(receiptDoors.postHandBackObligation).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      bookingId: "booking_ib_pl", taskId: "hand-back-school", amountCents: 12345, origin: "XERO", debtorRead: "plain", // review C: no booking row after the Payment row
    });
    expect(handBackFold.foldCorrectionBesideHandBack).toHaveBeenCalledExactlyOnceWith(expect.anything(), { paymentId: "pay_ib_pl", handBackCents: 12345 }); // ALP-1068
    const reason = mocks.manualRefundTaskCreate.mock.calls[0]?.[0]?.data?.reason;
    expect(reason).toContain("organisation");
    expect(reason).toContain("#3369");

    // And an admin is told, the way the other three anomalies in this arm do.
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 12345,
        memberName: "Tokoroa Primary School",
        errorMessage: expect.stringContaining("manual refund task"),
      }),
      CLUB_FORMAT_TEST,
    );

    // The booking is not resurrected, exactly as for a member.
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  it("raises only ONE hand-back task however often the webhook is replayed (#3369)", async () => {
    // Webhooks are delivered any number of times and this is money. The dedup
    // is on the (booking, payment, kind) triple rather than on status, so a
    // replay after an officer has CLOSED the task does not raise a second one.
    mockPostLockReconcileEvent({
      lockedBookingStatus: "CANCELLED",
      capacityAvailable: true,
      owner: "organisation",
    });
    mocks.manualRefundTaskFindFirst.mockResolvedValue({ id: "task_existing" });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.manualRefundTaskCreate).not.toHaveBeenCalled();
    // ALP-1068: no second task, so no second fold.
    expect(handBackFold.foldCorrectionBesideHandBack).not.toHaveBeenCalled();
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
  });

  it("still flips a booking that is unchanged after the lodge-lock re-read to PAID (#1587)", async () => {
    mockPostLockReconcileEvent({
      lockedBookingStatus: "PAYMENT_PENDING",
      capacityAvailable: true,
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // The #1587 guard falls through cleanly for a still-active booking: the
    // capacity gate runs and the PAID flip happens exactly as before.
    expect(mocks.checkCapacity).toHaveBeenCalled();
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_pl", status: "PAYMENT_PENDING" },
      data: {
        status: "PAID",
        draftExpiresAt: null,
      },
    });
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(sendBookingConfirmedEmail).toHaveBeenCalled();
  });

  it("MUTATION UNREAD: the late-capacity-failure credit leaves the invoice's corrections out when Xero names no amount (ALP-1117)", async () => {
    mockCapacityFailInboundEvent({ invoicePayments: [{ paymentID: "xpay_no_amount", status: "AUTHORISED" }] });
    handBackFold.refundedCentsNoRowShows.mockResolvedValueOnce(5000);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1 });

    const [[credit]] = mocks.memberCreditCreate.mock.calls;
    const [[payment]] = mocks.recordBookingEvent.mock.calls.filter(([event]) => event.type === "CREDITED");
    expect(credit.data.amountCents).toBe(7345);
    expect(payment.amountCents).toBe(7345);
  });

  it("owes notices that name no figure when nothing is left to credit, and keeps the officers' alert to check it (ALP-1376)", async () => {
    const txRef = mockCapacityFailInboundEvent();
    noteOnly.cents = 12345;
    try {
      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });
    } finally {
      noteOnly.cents = 0;
    }
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(recordLodgeFullNoticesOwed).toHaveBeenCalledExactlyOnceWith(txRef.current, {
      bookingId: "booking_ib_cap", figures: { method: "club_to_check", refundCents: 0, checkCents: 0, creditRestoredCents: 0 },
    });
    expect(vi.mocked(sendAdminPaymentFailureAlert).mock.calls.map(([alert]) => alert.errorMessage)).toEqual([expect.stringContaining("no member account credit was created")]);
  });

  // ALP-1376: each is the only reason on its own case; a clean credit sends no such alert (#3792's case above).
  it.each([
    { reason: "Xero gave no amount for one of its payments", payments: [{ paymentID: "xpay_ib_cap", amount: 123.45 }, { paymentID: "xpay_no_amount" }], cents: 0, doubt: null, credited: 12345, says: "could not be fully verified" },
    { reason: "a refund only its Xero note records came off it", payments: undefined, cents: 4345, doubt: null, credited: 8000, says: "$80.00 is left to give back" },
    { reason: "such a refund is not proved", payments: undefined, cents: 0, doubt: "no-amount", credited: 12345, says: "the app can't read its amount" },
  ])("MUTATION TO CHECK: the officers keep the payment alert beside a credit when $reason (ALP-1376)", async ({ payments, cents, doubt, credited, says }) => {
    mockCapacityFailInboundEvent({ invoicePayments: payments });
    Object.assign(noteOnly, { cents, doubt });
    try {
      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });
    } finally {
      Object.assign(noteOnly, { cents: 0, doubt: null });
    }
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ amountCents: credited }) });
    expect(vi.mocked(sendAdminPaymentFailureAlert).mock.calls.map(([alert]) => alert.errorMessage)).toEqual([expect.stringContaining(says)]);
    expect(deliverLodgeFullNotices).toHaveBeenCalledWith(expect.objectContaining({ figures: { method: "credit", refundCents: credited, checkCents: 0, creditRestoredCents: 0 } }), CLUB_FORMAT_TEST);
  });

  it("clamps the late-capacity-failure credit to the invoice's cash on a mixed invoice (#1459)", async () => {
    // The capacity-fail arm mints too: a live booking's invoice half-paid in
    // cash and half written off must credit only the cash portion.
    mockCapacityFailInboundEvent({ amountPaid: 61.72, invoicePayments: [] });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        memberId: "mem_cap",
        amountCents: 6172,
        sourceBookingId: "booking_ib_cap",
      }),
    });
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        localId: "pay_ib_cap",
        requestPayload: expect.objectContaining({
          queueType: "ACCOUNT_CREDIT_NOTE",
          refundAmountCents: 6172,
        }),
      })
    );
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: "CREDITED", amountCents: 6172 })
    );
    expect(deliverLodgeFullNotices).toHaveBeenCalledWith(
      expect.objectContaining({ bookingId: "booking_ib_cap", figures: { method: "credit", refundCents: 6172, checkCents: 0, creditRestoredCents: 0 } }),
      CLUB_FORMAT_TEST,
    );
    // #19: the late-capacity-failure waitlist re-processing is scoped to the
    // cancelled booking's own lodge, not the default lodge.
    expect(mocks.processWaitlist).toHaveBeenCalledWith(
      expect.objectContaining({ lodgeId: "lodge_ib_cap" }),
      CLUB_FORMAT_TEST,
    );
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.amountCents).toBe(6172);
    expect(alertArgs.errorMessage).toContain("mixed invoice");
  });

  // #1357 (F17): a member paying the stale open invoice of an already-cancelled
  // booking must not land silently — the money becomes an idempotent member
  // credit with its offsetting Xero account-credit note enqueued in the SAME
  // transaction, plus an admin alert and a member email.
  const txOperationUpdateMany = vi.fn().mockResolvedValue({ count: 1 });

  function mockAlreadyCancelledInboundEvent(params: {
    paymentStatus: string;
    existingCredit: { id: string; amountCents?: number } | null;
    // `null` omits the payments key entirely (degraded payload shape, #1435).
    invoicePayments?: unknown[] | null;
    amountPaid?: number;
    invoiceOverpayments?: unknown[];
    invoicePrepayments?: unknown[];
    xeroRefundCreditNoteId?: string | null;
    /** #3643: an organisation-owned booking (no member account). */
    owner?: "member" | "organisation";
    /** #3643: the payment's face amount; default 12345. */
    faceCents?: number;
    /** #3643: the invoice the payment carries; default by status, as before. */
    paymentXeroInvoiceId?: string | null;
    /** #3979: the invoice's total, and the credit notes Xero lists as applied. */
    invoiceTotal?: number;
    invoiceCreditNotes?: unknown[];
    /** #3979: the payment's rows as the settle reads them, when not just its receipt. */
    settleRows?: unknown[];
  }) {
    const organisationOwned = params.owner === "organisation";
    const faceCents = params.faceCents ?? 12345;
    const txRef: { current: unknown } = { current: null };
    txOperationUpdateMany.mockClear();
    mocks.transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) => {
        const tx = {
          // #3581: the paid-invoice path posts its receipt to the booking ledger.
          bookingLedgerLine: {
            findMany: async () => [],
            createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
              mocks.ledgerWrites.push(...data);
              return { count: data.length };
            },
          },
          $executeRaw: mocks.txExecuteRaw,
          processedWebhookEvent: { deleteMany: mocks.processedDeleteMany },
          xeroInboundEvent: { update: mocks.inboundUpdate },
          payment: {
            findUnique: mocks.paymentFindUnique,
            update: mocks.paymentUpdate,
          },
          paymentTransaction: {
            updateMany: mocks.paymentTransactionUpdateMany,
            findFirst: vi.fn().mockResolvedValue({ id: "ptx_primary" }),
            create: mocks.paymentTransactionCreate,
            // #3638: no card PRIMARY row, so no second instrument. #3979: the
            // settle's own read of the payment's rows (no `kind` filter) sees
            // the bank receipt this payment carries - captured once it was
            // settled, so a replay decides no figure again.
            findMany: vi.fn().mockImplementation(async (args: { where?: { kind?: unknown } }) =>
              args?.where?.kind === undefined && params.settleRows
                ? params.settleRows
                : args?.where?.kind === undefined &&
              ["SUCCEEDED", "REFUNDED", "PARTIALLY_REFUNDED"].includes(params.paymentStatus)
                ? [{ kind: "PRIMARY", source: "INTERNET_BANKING", status: params.paymentStatus, amountCents: faceCents, refundedAmountCents: 0 }]
                : []),
          },
          // #3638: the cancelled case reads this invoice's conflict marker; ALP-1131: its late-cash notices.
          bookingEvent: { findFirst: vi.fn().mockResolvedValue(null), findMany: async () => [] },
          booking: { update: mocks.bookingUpdate },
          memberCredit: {
            findFirst: mocks.memberCreditFindFirst,
            findMany: mocks.memberCreditFindMany,
            create: mocks.memberCreditCreate,
            aggregate: mocks.memberCreditAggregate,
          },
          // #3643: the part-payment review cover reads by marker; #3369 raises.
          manualRefundTask: {
            findUnique: mocks.manualRefundTaskFindUnique,
            updateMany: mocks.manualRefundTaskUpdateMany,
            // ALP-1117: a settled payment's late-cash tasks, read before more cash is owed back.
            findMany: mocks.manualRefundTaskFindMany,
            findFirst: mocks.manualRefundTaskFindFirst,
            create: mocks.manualRefundTaskCreate,
          },
          auditLog: { create: mocks.auditLogCreate },
          xeroObjectLink: { findFirst: mocks.txLinkFindFirst },
          xeroSyncOperation: {
            findFirst: mocks.txOperationFindFirst,
            findMany: mocks.txOperationFindMany,
            updateMany: txOperationUpdateMany,
          },
        };
        txRef.current = tx;
        return callback(tx);
      }
    );

    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_cancelled",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_cancelled",
        correlationKey: "corr_ib_cancelled",
        payload: { resourceId: "inv_ib_cancelled" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_cancelled" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_cancelled",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    const booking = {
      id: "booking_ib_cancelled",
      memberId: organisationOwned ? null : "mem_cancelled",
      organisationId: organisationOwned ? "org_cancelled" : null,
      organisation: organisationOwned
        ? { name: "Tokoroa Primary School", email: "office@tps.test" }
        : null,
      lodgeId: "lodge_ib_ac",
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      status: "CANCELLED",
      finalPriceCents: 12345,
      discountCents: 0,
      promoAdjustmentCents: 0,
      guests: [{ id: "guest_cancelled", nights: [] }],
      member: organisationOwned
        ? null
        : {
            email: "member@example.com",
            firstName: "Alice",
            lastName: "Smith",
          },
      promoRedemption: null,
    };
    const paymentXeroInvoiceId =
      params.paymentXeroInvoiceId !== undefined
        ? params.paymentXeroInvoiceId
        : params.paymentStatus === "SUCCEEDED"
          ? "inv_ib_cancelled"
          : null;
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        {
          id: "pay_ib_cancelled",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_cancelled",
          bookingId: "booking_ib_cancelled",
          amountCents: faceCents,
          status: params.paymentStatus,
          source: "INTERNET_BANKING",
          reference: "BOOKING-CANC1234",
          xeroInvoiceId: paymentXeroInvoiceId,
          xeroInvoiceNumber: null,
          booking,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_cancelled",
          bookingId: "booking_ib_cancelled",
          booking: { memberId: organisationOwned ? null : "mem_cancelled" },
        },
      ]);
    mocks.paymentFindUnique.mockResolvedValue({
      id: "pay_ib_cancelled",
      bookingId: "booking_ib_cancelled",
      amountCents: faceCents,
      status: params.paymentStatus,
      source: "INTERNET_BANKING",
      reference: "BOOKING-CANC1234",
      xeroInvoiceId: paymentXeroInvoiceId,
      xeroInvoiceNumber:
        params.paymentStatus === "SUCCEEDED" ? "INV-IB-CANCELLED" : null,
      internetBankingHoldSlots: true,
      xeroRefundCreditNoteId: params.xeroRefundCreditNoteId ?? null,
      booking,
    });
    mocks.memberCreditFindFirst.mockResolvedValue(params.existingCredit);
    if (params.existingCredit) mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: params.existingCredit.amountCents ?? faceCents } });
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_account_credit_cancelled" });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_ib_cancelled",
              invoiceNumber: "INV-IB-CANCELLED",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              ...(params.amountPaid !== undefined
                ? { amountPaid: params.amountPaid }
                : {}),
              ...(params.invoiceOverpayments
                ? { overpayments: params.invoiceOverpayments }
                : {}),
              ...(params.invoicePrepayments
                ? { prepayments: params.invoicePrepayments }
                : {}),
              ...(params.invoiceTotal !== undefined ? { total: params.invoiceTotal } : {}),
              ...(params.invoiceCreditNotes !== undefined ? { creditNotes: params.invoiceCreditNotes } : {}),
              ...(params.invoicePayments === null
                ? {}
                : {
                    payments: params.invoicePayments ?? [
                      {
                        paymentID: "xpay_ib_cancelled",
                        amount: 123.45,
                        invoiceNumber: "INV-IB-CANCELLED",
                        status: "AUTHORISED",
                      },
                    ],
                  }),
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    return txRef;
  }

  /*
    #3643 (`INV-PAY-108`, ORCHESTRATOR DECISION 3): a cancel that raised a
    part-payment review has told the treasurer to settle the recorded cash in
    Xero. While that review exists, open or closed, a later PAID event sizes
    nothing and mints nothing: it is written onto the review, in the same
    transaction, and a dismissed review goes back on the queue.

    Each review fixture also carries `partPaymentReviewRecordedCents`, the figure
    69820d1b3's cover sized "cash beyond the review" from. The code under test
    ignores it; it is there so these tests fail against that baseline.
  */
  describe("#3643: late cash on a reviewed payment goes to the review, never to money", () => {
    const succeeded = { found: 1, processed: 1, succeeded: 1, failed: 0, skipped: 0 };
    const review = (overrides: Record<string, unknown> = {}) => ({
      id: "review_1",
      bookingId: "booking_ib_cancelled",
      kind: "CANCELLED_BOOKING_HAND_BACK",
      amountCents: null,
      raisedAmountCents: null,
      status: "OPEN",
      completedAt: null,
      completedByMemberId: null,
      note: null,
      partPaymentReviewXeroPaidAt: null,
      partPaymentReviewRecordedCents: 5000,
      lateCashXeroPaymentIds: [],
      booking: { memberId: "mem_cancelled" },
      ...overrides,
    });
    const dismissed = {
      status: "DISMISSED",
      completedAt: new Date("2026-06-20T00:00:00.000Z"),
      completedByMemberId: "treasurer_1",
      note: "Refunded the $50 in Xero.",
    };
    const reopenEntries = () =>
      mocks.auditLogCreate.mock.calls
        .map(([arg]) => (arg as { data: Record<string, unknown> }).data)
        .filter((data) => data.action === "booking-payment.manual-refund-task.reopen");

    it("organisation, dismissed review: raises no hand-back, reopens the review and notes the date and cash on it", async () => {
      mockAlreadyCancelledInboundEvent({
        paymentStatus: "PENDING",
        existingCredit: null,
        owner: "organisation",
        faceCents: 20000,
        paymentXeroInvoiceId: "inv_ib_cancelled",
        amountPaid: 200,
      });
      mocks.manualRefundTaskFindFirst.mockResolvedValue(null);
      mocks.manualRefundTaskFindUnique.mockResolvedValue(
        review({ ...dismissed, booking: { memberId: null } }),
      );
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      expect(mocks.manualRefundTaskFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { partPaymentReviewPaymentId: "pay_ib_cancelled" },
        }),
      );
      expect(mocks.manualRefundTaskCreate).not.toHaveBeenCalled();
      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledTimes(1);
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith({
        where: { id: "review_1", status: "DISMISSED", partPaymentReviewXeroPaidAt: null },
        data: {
          partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:00:00.000Z"),
          partPaymentReviewXeroPaidCents: 20000,
          lateCashXeroPaymentIds: ["xpay_ib_cancelled"],
          status: "OPEN",
          completedAt: null,
          completedByMemberId: null,
        },
      });
      const [entry] = reopenEntries();
      expect(entry).toMatchObject({ entityId: "review_1" });
      // The system reopened it: no acting member is invented.
      expect(entry?.actorMemberId ?? null).toBeNull();
      expect(entry?.memberId ?? null).toBeNull();
      expect(sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
      expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          errorMessage: expect.stringContaining("put back on the queue"),
        }),
        CLUB_FORMAT_TEST,
      );
    });

    it("organisation, open review after the rest was cleared by credit note: notes it, leaves it open, raises nothing", async () => {
      // $200 booking, $50 paid before the cancel; the treasurer clears the
      // other $150 with a credit note, so Xero reports PAID with $50 of cash.
      mockAlreadyCancelledInboundEvent({
        paymentStatus: "PENDING",
        existingCredit: null,
        owner: "organisation",
        faceCents: 20000,
        paymentXeroInvoiceId: "inv_ib_cancelled",
        amountPaid: 50,
      });
      mocks.manualRefundTaskFindFirst.mockResolvedValue(null);
      mocks.manualRefundTaskFindUnique.mockResolvedValue(review({ booking: { memberId: null } }));
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      expect(mocks.manualRefundTaskCreate).not.toHaveBeenCalled();
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith({
        where: { id: "review_1", status: "OPEN", partPaymentReviewXeroPaidAt: null },
        data: {
          partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:00:00.000Z"),
          partPaymentReviewXeroPaidCents: 5000,
          lateCashXeroPaymentIds: ["xpay_ib_cancelled"],
        },
      });
      expect(reopenEntries()).toEqual([]);
      expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({
          errorMessage: expect.stringContaining("still open on the queue"),
        }),
        CLUB_FORMAT_TEST,
      );
    });

    it("member, dismissed review: mints no credit, reopens the review and notes the cash", async () => {
      mockAlreadyCancelledInboundEvent({
        paymentStatus: "PENDING",
        existingCredit: null,
        paymentXeroInvoiceId: "inv_ib_cancelled",
      });
      mocks.manualRefundTaskFindUnique.mockResolvedValue(review(dismissed));
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith({
        where: { id: "review_1", status: "DISMISSED", partPaymentReviewXeroPaidAt: null },
        data: expect.objectContaining({
          partPaymentReviewXeroPaidCents: 12345,
          status: "OPEN",
        }),
      });
      expect(reopenEntries()).toHaveLength(1);
      expect(sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    });

    it("member, open review: mints no credit, notes the cash and leaves the review open", async () => {
      mockAlreadyCancelledInboundEvent({
        paymentStatus: "PENDING",
        existingCredit: null,
        paymentXeroInvoiceId: "inv_ib_cancelled",
      });
      mocks.manualRefundTaskFindUnique.mockResolvedValue(review());
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith({
        where: { id: "review_1", status: "OPEN", partPaymentReviewXeroPaidAt: null },
        data: {
          partPaymentReviewXeroPaidAt: new Date("2026-07-01T00:00:00.000Z"),
          partPaymentReviewXeroPaidCents: 12345,
          lateCashXeroPaymentIds: ["xpay_ib_cancelled"],
        },
      });
      expect(reopenEntries()).toEqual([]);
    });

    it("a replay that finds the note already on the review writes nothing, reopens nothing and alerts nobody", async () => {
      mockAlreadyCancelledInboundEvent({
        paymentStatus: "PENDING",
        existingCredit: null,
        paymentXeroInvoiceId: "inv_ib_cancelled",
      });
      mocks.manualRefundTaskFindUnique.mockResolvedValue(
        review({
          ...dismissed,
          partPaymentReviewRecordedCents: null,
          partPaymentReviewXeroPaidAt: new Date("2026-06-25T00:00:00.000Z"),
          partPaymentReviewXeroPaidCents: 12345,
        }),
      );

      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expect(reopenEntries()).toEqual([]);
      expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("MUTATION MORE CASH: a settled payment's further cash is noted on its closed review, which reopens; no task, no credit (ALP-1117)", async () => {
      mockAlreadyCancelledInboundEvent({ paymentStatus: "SUCCEEDED", existingCredit: null });
      const notedAt = new Date("2026-06-25T00:00:00.000Z");
      mocks.manualRefundTaskFindUnique.mockResolvedValue(
        review({ ...dismissed, partPaymentReviewXeroPaidAt: notedAt, partPaymentReviewXeroPaidCents: 12000 }),
      );
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledExactlyOnceWith({
        where: { id: "review_1", status: "DISMISSED", partPaymentReviewXeroPaidAt: notedAt },
        data: expect.objectContaining({ partPaymentReviewXeroPaidCents: 12345, status: "OPEN" }),
      });
      expect(mocks.manualRefundTaskCreate).not.toHaveBeenCalled();
      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expect(sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    });

    it("R6-3: a member's reviewed payment, then a replayed PAID, raises no 'later cash' alert asking for the reviewed amount", async () => {
      // First event: the payment never settled, a review names it.
      mockAlreadyCancelledInboundEvent({
        paymentStatus: "PENDING",
        existingCredit: null,
        paymentXeroInvoiceId: "inv_ib_cancelled",
      });
      mocks.manualRefundTaskFindUnique.mockResolvedValue(review());
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });
      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      // The replay: the first event flipped the payment to SUCCEEDED, and the
      // credit lookup sees whatever the first event minted.
      const minted = mocks.memberCreditCreate.mock.calls[0]?.[0]?.data as
        | { amountCents: number }
        | undefined;
      mockAlreadyCancelledInboundEvent({
        paymentStatus: "SUCCEEDED",
        existingCredit: minted ? { id: "credit_1", amountCents: minted.amountCents } : null,
      });
      await expect(processStoredXeroInboundEvents()).resolves.toEqual(succeeded);

      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      const messages = vi
        .mocked(sendAdminPaymentFailureAlert)
        .mock.calls.map(([args]) => (args as { errorMessage: string }).errorMessage);
      expect(messages.some((message) => message.includes("that has not been dealt with"))).toBe(false);
      expect(messages.some((message) => message.includes("top up the member's account credit"))).toBe(false);
    });
  });

  it("credits and alerts when an Internet Banking payment lands on an already-cancelled booking (#1357)", async () => {
    const txRef = mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // The booking keeps its CANCELLED status — no status write at all.
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    // The credit dedupe keys on THIS pipeline's own descriptions — never on
    // amount, which collides with unrelated cancellation-flow credit rows.
    expect(mocks.memberCreditFindFirst).toHaveBeenCalledWith({
      where: {
        memberId: "mem_cancelled",
        sourceBookingId: "booking_ib_cancelled",
        type: "CANCELLATION_REFUND",
        description: {
          in: [
            "Internet Banking payment credit for booking booking_",
            "Internet Banking payment credit for cancelled booking booking_",
          ],
        },
      },
      select: { id: true },
    });
    // The now-obsolete invoice-clearing refund note was retired in the SAME
    // transaction (real cash arrived; the note would post a fictional refund).
    expect(txOperationUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        localId: "pay_ib_cancelled",
        status: "PENDING",
        correlationKey: {
          // #4146: the id's `_` escaped, so `LIKE` matches it literally.
          startsWith: "payment:pay\\_ib\\_cancelled:refund-credit-note:",
        },
      }),
      data: { status: "CANCELLED" },
    });
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        memberId: "mem_cancelled",
        amountCents: 12345,
        type: "CANCELLATION_REFUND",
        sourceBookingId: "booking_ib_cancelled",
      }),
    });
    // The offsetting account-credit note was enqueued through the SAME
    // transaction client as the credit.
    expect(txRef.current).not.toBeNull();
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "Payment",
        localId: "pay_ib_cancelled",
        // #4685: the row names the credit this arm minted, for its note's stamp.
        requestPayload: {
          queueType: "ACCOUNT_CREDIT_NOTE",
          refundAmountCents: 12345,
          memberCreditId: "credit_1",
        },
        store: txRef.current,
      })
    );
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 12345,
        errorMessage: expect.stringContaining("already-cancelled booking"),
      }),
      CLUB_FORMAT_TEST,
    );
    expect(sendBookingCancelledEmail).toHaveBeenCalledWith(
      {
        bookingId: "booking_ib_cancelled",
        recipientMemberId: "mem_cancelled",
      },
      "member@example.com",
      "Alice",
      expect.any(Date),
      expect.any(Date),
      12345,
      CLUB_FORMAT_TEST,
      "credit",
      0,
      "lodge_ib_ac"
    );
    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
  });

  // #3535: a hold released since then carries the booking-anchored clearing
  // note, never `payment.xeroRefundCreditNoteId`. The alert must still say a
  // clearing note was already issued, and a still-pending one is retired.
  it("keeps the clearing-note warning for a hold released on the booking-anchored path, and retires a pending note (#3535)", async () => {
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
    });
    mocks.txLinkFindFirst.mockImplementation(async ({ where }: { where: Record<string, unknown> }) =>
      where.localModel === "Booking" && where.role === "MODIFICATION_CREDIT_NOTE"
        ? { id: "link_clearing_note" }
        : null
    );

    await processStoredXeroInboundEvents();

    expect(txOperationUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        localModel: "Booking",
        localId: "booking_ib_cancelled",
        status: "PENDING",
        queueType: "MODIFICATION_CREDIT_NOTE",
      }),
      data: { status: "CANCELLED" },
    });
    const alerts = (sendAdminPaymentFailureAlert as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => (call[0] as { errorMessage: string }).errorMessage
    );
    expect(alerts.some((message) => message.includes("invoice-clearing credit note was ALREADY issued"))).toBe(true);
    expect(alerts.some((message) => message.includes("remove the clearing note's allocation or void the clearing note"))).toBe(true);
  });

  it("stays silent on a webhook replay for an already-credited cancelled booking (#1357)", async () => {
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "SUCCEEDED",
      existingCredit: { id: "credit_existing" },
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // Replay: no second credit, no second account-credit outbox row (the
    // pipeline's own inbound-event operation rows don't count), no alert spam.
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    const accountCreditEnqueues = mocks.startXeroSyncOperation.mock.calls.filter(
      ([input]) => input?.requestPayload?.queueType === "ACCOUNT_CREDIT_NOTE"
    );
    expect(accountCreditEnqueues).toHaveLength(0);
    expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(sendBookingCancelledEmail).not.toHaveBeenCalled();
  });

  // The killer counter-case (#1357 review): our OWN invoice-clearing credit
  // notes flip invoices to PAID by ALLOCATION — zero cash. Every ordinary
  // unpaid-IB cancellation produces this event, and it must mint nothing.
  it("mints nothing when the invoice was cleared by credit allocation, not cash (#1357)", async () => {
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "FAILED",
      existingCredit: null,
      amountPaid: 0,
      invoicePayments: [],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    const accountCreditEnqueues = mocks.startXeroSyncOperation.mock.calls.filter(
      ([input]) => input?.requestPayload?.queueType === "ACCOUNT_CREDIT_NOTE"
    );
    expect(accountCreditEnqueues).toHaveLength(0);
    expect(txOperationUpdateMany).not.toHaveBeenCalled();
    expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(sendBookingCancelledEmail).not.toHaveBeenCalled();
    // #1435: not only is nothing minted — nothing SETTLES either. The FAILED
    // payment and its PRIMARY transaction keep their status (money never
    // arrived), no fallback SUCCEEDED transaction row is created, and the
    // only writes are identifier stamps (linkage, never status) so a later
    // real-cash event for this invoice still matches the payment.
    expect(mocks.paymentTransactionCreate).not.toHaveBeenCalled();
    for (const [args] of mocks.paymentTransactionUpdateMany.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith({
      where: {
        paymentId: { in: ["pay_ib_cancelled"] },
        source: "INTERNET_BANKING",
        kind: "PRIMARY",
        xeroInvoiceId: null,
      },
      data: {
        xeroInvoiceId: "inv_ib_cancelled",
        xeroInvoiceNumber: "INV-IB-CANCELLED",
      },
    });
    expect(mocks.paymentUpdateMany).toHaveBeenCalledWith({
      where: { id: { in: ["pay_ib_cancelled"] }, xeroInvoiceId: null },
      data: {
        xeroInvoiceId: "inv_ib_cancelled",
        xeroInvoiceNumber: "INV-IB-CANCELLED",
      },
    });
    for (const [args] of mocks.paymentUpdate.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  // #1459: a mixed invoice — the member part-pays a cancelled booking's stale
  // open invoice in cash while the remainder is cleared by credit allocation —
  // reports PAID with amountPaid equal to ONLY the cash portion. The mint must
  // track the cash that actually arrived, never the payment's face amount.
  it("mints only the cash portion of a mixed cash-plus-allocation invoice (#1459)", async () => {
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 61.72,
      invoicePayments: [],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // The credit, its offsetting Xero account-credit note, the member email,
    // and the booking event all carry the CASH portion — one consistent
    // amount everywhere.
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        memberId: "mem_cancelled",
        amountCents: 6172,
        type: "CANCELLATION_REFUND",
        sourceBookingId: "booking_ib_cancelled",
      }),
    });
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        localId: "pay_ib_cancelled",
        requestPayload: expect.objectContaining({
          queueType: "ACCOUNT_CREDIT_NOTE",
          refundAmountCents: 6172,
        }),
      })
    );
    expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: "CREDITED",
        amountCents: 6172,
        reason: expect.stringContaining("cash portion"),
      })
    );
    expect(sendBookingCancelledEmail).toHaveBeenCalledWith(
      {
        bookingId: "booking_ib_cancelled",
        recipientMemberId: "mem_cancelled",
      },
      "member@example.com",
      "Alice",
      expect.any(Date),
      expect.any(Date),
      6172,
      CLUB_FORMAT_TEST,
      "credit",
      0,
      "lodge_ib_ac"
    );
    // The admin alert names both amounts so the operator can verify the
    // allocation source (routine clearing-note echo vs. write-off vs. an
    // applied member credit note).
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 6172,
        errorMessage: expect.stringContaining("mixed invoice"),
      }),
      CLUB_FORMAT_TEST,
    );
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).toContain("$61.72");
    expect(alertArgs.errorMessage).toContain("$123.45");
    // Remainder cash never auto-credits — the alert says so up front.
    expect(alertArgs.errorMessage).toContain("NOT credit automatically");
    // Exactly one alert, and the clearing-note retirement still runs on the
    // partial-mint path (the invoice is settled; executing the pending note
    // would book a fictional cash refund).
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    expect(txOperationUpdateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({
        localId: "pay_ib_cancelled",
        status: "PENDING",
        correlationKey: {
          // #4146: the id's `_` escaped, so `LIKE` matches it literally.
          startsWith: "payment:pay\\_ib\\_cancelled:refund-credit-note:",
        },
      }),
      data: { status: "CANCELLED" },
    });
    // The partial mint is visible in the reconcile result that lands in the
    // inbound audit metadata.
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.invoice.reconciled",
        metadata: expect.objectContaining({
          internetBankingPaymentSync: expect.objectContaining({
            creditedInternetBankingBookings: 1,
            partialCashCreditedInternetBankingBookings: 1,
          }),
        }),
      }),
    });
  });

  it("mints the full amount when amountPaid exactly covers the payment (#1459)", async () => {
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 123.45,
      invoicePayments: [],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 12345 }),
    });
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).not.toContain("mixed invoice");
    expect(alertArgs.errorMessage).not.toContain("could not be fully verified");
  });

  it("stays silent on a mixed-invoice replay whose cash matches the minted credit (#1459)", async () => {
    // The state a partial mint leaves behind: payment settled, pipeline
    // credit for the cash portion, same mixed payload replayed.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "SUCCEEDED",
      existingCredit: { id: "credit_existing", amountCents: 6172 },
      amountPaid: 61.72,
      invoicePayments: [],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(sendBookingCancelledEmail).not.toHaveBeenCalled();
  });

  it("owes the difference back by one task, and says so, when later cash exceeds the minted credit (#1459, ALP-1117)", async () => {
    // After a partial mint the operator fixes the wrong allocation and the
    // member banks the remainder: the next PAID event carries MORE verified
    // cash than was credited. The gates stop a second mint (deliberate), so
    // the difference is a hand-back task, and the officers are told.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "SUCCEEDED",
      existingCredit: { id: "credit_existing" },
      amountPaid: 123.45,
      invoicePayments: [],
      // The receipt kept the stored figure, so it holds the later cash already.
      settleRows: [{ kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", reason: "xero_invoice_paid_reconciliation", amountCents: 12345, refundedAmountCents: 0 }],
    });
    mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: 6172 } });
    mocks.manualRefundTaskCreate.mockResolvedValueOnce({ id: "hand-back-later" });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(sendBookingCancelledEmail).not.toHaveBeenCalled();
    expect(mocks.manualRefundTaskCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        paymentId: "pay_ib_cancelled",
        amountCents: 6173,
        occurrenceKey: "later-cash-hand-back:pay_ib_cancelled:12345",
      }),
      select: { id: true },
    });
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.amountCents).toBe(6173);
    expect(alertArgs.errorMessage).toContain("$61.73");
    expect(alertArgs.errorMessage).toContain("$123.45");
    expect(alertArgs.errorMessage).toContain("$61.72");
    expect(alertArgs.errorMessage).toContain("never credited automatically");
  });

  it("MUTATION UNREAD: credits a member less the invoice's corrections when Xero names no amount (ALP-1117)", async () => {
    // $123.45 booking, $50 already corrected in Xero and counted in the stored total; the cash carries no figure.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      paymentXeroInvoiceId: "inv_ib_cancelled",
      invoicePayments: [{ paymentID: "xpay_no_amount", status: "AUTHORISED" }],
    });
    handBackFold.refundedCentsNoRowShows.mockResolvedValueOnce(5000);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1 });

    expect(mocks.memberCreditCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ amountCents: 7345 }),
    });
  });

  it("caps the aggregate mint at the invoice's cash across two never-settled payments on one invoice (#1505)", async () => {
    // Two never-settled Internet Banking payments (distinct cancelled
    // bookings) are matched to ONE invoice whose cash ($100.00) covers only
    // part of their combined face ($80.00 + $80.00). The #1459 per-payment
    // clamp alone would mint min($80, $100) = $80 for EACH — $160 aggregate,
    // more than the invoice's cash. The #1505 aggregate cap apportions the
    // invoice's cash: the first payment mints its full $80, the second is
    // capped at the $20 remaining, so the aggregate is EXACTLY the invoice's
    // $100 cash — never more.
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_agg",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_agg",
        correlationKey: "corr_ib_agg",
        payload: { resourceId: "inv_ib_agg" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_agg" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_agg_a",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
        {
          localModel: "Payment",
          localId: "pay_ib_agg_b",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);

    const bookingA = {
      id: "booking_ib_agg_a",
      memberId: "mem_agg_a",
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      status: "CANCELLED",
      finalPriceCents: 8000,
      discountCents: 0,
      promoAdjustmentCents: 0,
      guests: [{ id: "guest_agg_a", nights: [] }],
      member: { email: "alice@example.com", firstName: "Alice", lastName: "Smith" },
      promoRedemption: null,
    };
    const bookingB = {
      id: "booking_ib_agg_b",
      memberId: "mem_agg_b",
      checkIn: new Date("2026-07-14"),
      checkOut: new Date("2026-07-16"),
      status: "CANCELLED",
      finalPriceCents: 8000,
      discountCents: 0,
      promoAdjustmentCents: 0,
      guests: [{ id: "guest_agg_b", nights: [] }],
      member: { email: "bob@example.com", firstName: "Bob", lastName: "Jones" },
      promoRedemption: null,
    };

    // syncLinkedPaymentInvoiceMetadata then syncInternetBankingPaymentsForPaidInvoice.
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        { id: "pay_ib_agg_a", xeroInvoiceId: null, xeroInvoiceNumber: null },
        { id: "pay_ib_agg_b", xeroInvoiceId: null, xeroInvoiceNumber: null },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_agg_a",
          bookingId: "booking_ib_agg_a",
          amountCents: 8000,
          status: "PENDING",
          source: "INTERNET_BANKING",
          reference: "BOOKING-AGGA",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          booking: bookingA,
        },
        {
          id: "pay_ib_agg_b",
          bookingId: "booking_ib_agg_b",
          amountCents: 8000,
          status: "PENDING",
          source: "INTERNET_BANKING",
          reference: "BOOKING-AGGB",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          booking: bookingB,
        },
      ])
      // resolveXeroAuditSubjects, resolving the audit-log subjects for the two
      // Payment→INVOICE links.
      .mockResolvedValueOnce([
        {
          id: "pay_ib_agg_a",
          bookingId: "booking_ib_agg_a",
          booking: { memberId: "mem_agg_a" },
        },
        {
          id: "pay_ib_agg_b",
          bookingId: "booking_ib_agg_b",
          booking: { memberId: "mem_agg_b" },
        },
      ]);

    const freshById: Record<string, unknown> = {
      pay_ib_agg_a: {
        id: "pay_ib_agg_a",
        bookingId: "booking_ib_agg_a",
        amountCents: 8000,
        status: "PENDING",
        source: "INTERNET_BANKING",
        reference: "BOOKING-AGGA",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        internetBankingHoldSlots: true,
        xeroRefundCreditNoteId: null,
        booking: bookingA,
      },
      pay_ib_agg_b: {
        id: "pay_ib_agg_b",
        bookingId: "booking_ib_agg_b",
        amountCents: 8000,
        status: "PENDING",
        source: "INTERNET_BANKING",
        reference: "BOOKING-AGGB",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
        internetBankingHoldSlots: true,
        xeroRefundCreditNoteId: null,
        booking: bookingB,
      },
    };
    mocks.paymentFindUnique.mockImplementation(
      async ({ where }: { where: { id: string } }) => freshById[where.id] ?? null
    );
    mocks.memberCreditFindFirst.mockResolvedValue(null);
    // Simulate the DB accumulation the aggregate cap reads back under the
    // advisory lock: booking A has minted nothing when A's cap is computed;
    // A's $80.00 credit is committed and visible when B's cap is computed.
    mocks.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: 8000 } });
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_agg" });

    const txOperationUpdateMany = vi.fn().mockResolvedValue({ count: 1 });
    mocks.transaction.mockImplementation(
      async (callback: (tx: unknown) => Promise<unknown>) =>
        callback({
          // #3581: the paid-invoice path posts its receipt to the booking ledger.
          bookingLedgerLine: {
            findMany: async () => [],
            createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
              mocks.ledgerWrites.push(...data);
              return { count: data.length };
            },
          },
          $executeRaw: mocks.txExecuteRaw,
          processedWebhookEvent: { deleteMany: mocks.processedDeleteMany },
          xeroInboundEvent: { update: mocks.inboundUpdate },
          payment: {
            findUnique: mocks.paymentFindUnique,
            update: mocks.paymentUpdate,
          },
          paymentTransaction: {
            updateMany: mocks.paymentTransactionUpdateMany,
            findFirst: vi.fn().mockResolvedValue({ id: "ptx_primary" }),
            create: mocks.paymentTransactionCreate,
            // #3638: no card PRIMARY row, so no second instrument.
            findMany: vi.fn().mockResolvedValue([]),
          },
          // #3638: the cancelled case reads this invoice's conflict marker.
          bookingEvent: { findFirst: vi.fn().mockResolvedValue(null), create: mocks.txBookingEventCreate },
          booking: { update: mocks.bookingUpdate },
          memberCredit: {
            findFirst: mocks.memberCreditFindFirst,
            create: mocks.memberCreditCreate,
            aggregate: mocks.memberCreditAggregate,
          },
          // #3643: no part-payment review names the payment.
          manualRefundTask: { findUnique: mocks.manualRefundTaskFindUnique },
          xeroObjectLink: { findFirst: mocks.txLinkFindFirst, findMany: mocks.txLinkFindMany },
          bookingModification: { findMany: mocks.txBookingModificationFindMany },
          xeroSyncOperation: {
            findFirst: mocks.txOperationFindFirst,
            updateMany: txOperationUpdateMany,
          },
        })
    );

    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_ib_agg",
              invoiceNumber: "INV-IB-AGG",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              amountPaid: 100.0,
              payments: [],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // Two credits: the first payment's full face, the second apportioned to the
    // invoice's remaining cash.
    const mintedAmounts = mocks.memberCreditCreate.mock.calls.map(
      ([args]) => args.data.amountCents
    );
    expect(mintedAmounts).toEqual([8000, 2000]);
    // The invariant: the aggregate mint equals EXACTLY the invoice's cash — the
    // per-payment clamp alone would have minted 8000 + 8000 = 16000.
    expect(mintedAmounts.reduce((a, b) => a + b, 0)).toBe(10000);
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amountCents: 8000,
        sourceBookingId: "booking_ib_agg_a",
      }),
    });
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amountCents: 2000,
        sourceBookingId: "booking_ib_agg_b",
      }),
    });

    // #3979 (review N): the invoice's complete cash is not either payment's
    // alone, so neither receipt nor payment figure is rewritten to it.
    for (const [args] of mocks.paymentTransactionUpdateMany.mock.calls) {
      expect(args.data).not.toHaveProperty("amountCents");
      expect(args.data).not.toHaveProperty("reason");
    }
    for (const [args] of mocks.paymentUpdate.mock.calls) {
      expect(args.data).not.toHaveProperty("amountCents");
    }

    // The offsetting account-credit notes mirror the minted (not face) amounts.
    const enqueuedAmounts = mocks.startXeroSyncOperation.mock.calls
      .filter(([input]) => input?.requestPayload?.queueType === "ACCOUNT_CREDIT_NOTE")
      .map(([input]) => input.requestPayload.refundAmountCents);
    expect(enqueuedAmounts).toEqual([8000, 2000]);

    // The capped payment raises a loud alert naming the aggregate-cap reason —
    // never a silent overmint.
    const cappedAlert = vi
      .mocked(sendAdminPaymentFailureAlert)
      .mock.calls.map(([args]) => args)
      .find((args) => args.amountCents === 2000);
    expect(cappedAlert).toBeDefined();
    expect(cappedAlert?.errorMessage).toContain(
      "aggregate credit across all payments on one invoice can never exceed the invoice's cash"
    );
    expect(cappedAlert?.errorMessage).toContain("remaining cash");

    // Both bookings are credited; exactly one of them is a partial (capped) mint.
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.invoice.reconciled",
        metadata: expect.objectContaining({
          internetBankingPaymentSync: expect.objectContaining({
            creditedInternetBankingBookings: 2,
            partialCashCreditedInternetBankingBookings: 1,
          }),
        }),
      }),
    });
  });

  // ALP-1153: `Payment.xeroInvoiceId` is unique, so of two payments on one
  // invoice only its holder settles. Its id sorts last here, and the other may
  // hold an older invoice, so neither the id nor "holds some invoice" finds it.
  it.each(
    [null, "inv_ib_older"].flatMap((otherHolds) => [
      { otherHolds, readFirst: "holder" },
      { otherHolds, readFirst: "other" },
    ])
  )("MUTATION settles the invoice's holder before a refused payment holding $otherHolds, with the $readFirst read first", async ({ otherHolds, readFirst }) => {
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      paymentXeroInvoiceId: "inv_ib_cancelled",
    });
    const holder = await mocks.paymentFindUnique();
    const other = {
      ...holder,
      id: "pay_ib_another",
      bookingId: "booking_ib_another",
      xeroInvoiceId: otherHolds,
      booking: { ...holder.booking, id: "booking_ib_another" },
    };
    const rows = readFirst === "holder" ? [holder, other] : [other, holder];
    mocks.paymentFindMany.mockReset().mockImplementation(async (args: { include?: unknown }) => (args.include ? rows : []));
    mocks.paymentFindUnique.mockImplementation(async ({ where }: { where: { id: string } }) =>
      rows.find((payment) => payment.id === where.id) ?? null
    );
    mocks.paymentUpdate.mockImplementation(async ({ where, data }: { where: { id: string }; data: { xeroInvoiceId?: string } }) => {
      if (where.id === other.id && data.xeroInvoiceId === holder.xeroInvoiceId) {
        throw Object.assign(new Error("unique"), { code: "P2002" });
      }
      return {};
    });

    // The refused payment still fails the event, for an operator.
    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 0, failed: 1 });

    // The cash is owed back once, to the holder's booking.
    expect(mocks.memberCreditCreate).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ amountCents: 12345, sourceBookingId: "booking_ib_cancelled" }),
    });
    expect(mocks.paymentUpdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: other.id }, data: expect.objectContaining({ xeroInvoiceId: "inv_ib_cancelled" }) })
    );
  });

  it("floors the mint at verified cash when an allocation component is unreadable (#1459)", async () => {
    // A usable amountPaid plus a number-less overpayment stub: the verified
    // floor mints (never the full-amount fallback, which could over-credit),
    // and the alert flags the figures as unverified.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 61.72,
      invoicePayments: [],
      invoiceOverpayments: [{ overpaymentID: "xover_degraded" }],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 6172 }),
    });
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).toContain("mixed invoice");
    expect(alertArgs.errorMessage).toContain("could not be fully verified");
  });

  it("sizes the mint from a prepayment total when appliedAmount is absent, flagged unverified (#1459)", async () => {
    // The total is an upper bound (the prepayment may be partly applied
    // elsewhere) — still clamped, and the alert marks the figure unverified.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 0,
      invoicePayments: [],
      invoicePrepayments: [{ prepaymentID: "xpre_1", total: 61.72 }],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 6172 }),
    });
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).toContain("mixed invoice");
    expect(alertArgs.errorMessage).toContain("could not be fully verified");
  });

  it("alerts instead of settling silently when cash-classified evidence quantifies to zero (#1459)", async () => {
    // Classifier and quantifier disagree: an overpayment entry with an
    // explicit zero allocation passes the boolean cash gate but proves no
    // money. The payment settles (gate semantics unchanged) with no credit —
    // that state must never be silent.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 0,
      invoicePayments: [],
      invoiceOverpayments: [{ overpaymentID: "xover_zero", appliedAmount: 0 }],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    const accountCreditEnqueues = mocks.startXeroSyncOperation.mock.calls.filter(
      ([input]) => input?.requestPayload?.queueType === "ACCOUNT_CREDIT_NOTE"
    );
    expect(accountCreditEnqueues).toHaveLength(0);
    expect(sendBookingCancelledEmail).not.toHaveBeenCalled();
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledTimes(1);
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).toContain("quantifies to zero");
  });

  it("never calls a #1765 payment's credit partial: the face is the receipt, not the payment's total with its refunded card (#3979 review J)", async () => {
    // $300 captured by card and refunded before the switch; the bank transfer
    // of $200 arrives after the cancel. The payment's total is $500.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "FAILED",
      existingCredit: null,
      amountPaid: 200.0,
      invoicePayments: [],
      faceCents: 50000,
      invoiceTotal: 200.0,
      settleRows: [
        { kind: "PRIMARY", source: "STRIPE", status: "REFUNDED", amountCents: 30000, refundedAmountCents: 30000 },
        { kind: "PRIMARY", source: "INTERNET_BANKING", status: "FAILED", amountCents: 20000, refundedAmountCents: 0 },
      ],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 20000 }),
    });
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).not.toContain("mixed invoice");
  });

  it("names the part of a cancelled booking's invoice cleared some other way, from the invoice's total (#1459, #3979 review I)", async () => {
    // A $150.00 invoice (the booking re-priced up before it was raised), $61.72
    // paid in cash, the rest written off: the alert names what the invoice
    // expected, not the stale $123.45 the payment was born with.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 61.72,
      invoicePayments: [],
      invoiceTotal: 150.0,
      invoiceCreditNotes: [{ creditNoteID: "cn_write_off", appliedAmount: 88.28 }],
    });
    mocks.memberCreditFindMany.mockResolvedValue([]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 6172 }),
    });
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).toContain("mixed invoice");
    expect(alertArgs.errorMessage).toContain("whose $150.00 payment");
  });

  it("does not call a cancelled booking's invoice mixed for the member's own applied credit (#3979 review I)", async () => {
    // A $150.00 invoice, $26.55 of it the member's account credit applied as a
    // credit note, the other $123.45 paid in cash.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 123.45,
      invoicePayments: [],
      invoiceTotal: 150.0,
      invoiceCreditNotes: [{ creditNoteID: "cn_member_credit", appliedAmount: 26.55 }],
    });
    mocks.memberCreditFindMany.mockResolvedValue([{ xeroCreditNoteId: "cn_member_credit" }]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).not.toContain("mixed invoice");
  });

  it("mints the invoice's whole cash when it is more than the stale recorded figure (#3979)", async () => {
    // The booking was re-priced up before its invoice was raised: the
    // invoice billed, and the member paid, more than the payment was born
    // with. The cash is this payment's alone, so it is recorded and credited
    // in full - the stale figure no longer under-mints it.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 150.0,
      invoicePayments: [],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_ib_cancelled" },
      data: { amountCents: 15000, refundedAmountCents: 0 },
    });
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 15000 }),
    });
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).not.toContain("mixed invoice");
  });

  it("clamps the mint to the payment amount when the invoice cash exceeds it but cannot be read exactly (#1459, #3979)", async () => {
    // A figure that is not exactly this payment's cash is never recorded, so
    // the payment keeps its own amount and the mint never exceeds it.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 999.99,
      invoicePayments: [],
      invoiceOverpayments: [{ overpaymentID: "xover_unread", total: "not-a-number" }],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 12345 }),
    });
    // Full-amount mint: the standard alert, not the mixed-invoice one.
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 12345,
        errorMessage: expect.stringContaining("already-cancelled booking"),
      }),
      CLUB_FORMAT_TEST,
    );
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).not.toContain("mixed invoice");
  });

  it("sizes the mint from overpayment allocations (#1459)", async () => {
    // Operator-reconciled overpayment cash: amountPaid stays 0 (allocations
    // accrue to amountCredited) but the applied overpayment is real member
    // money — it both passes the cash gate (#1435) and sizes the mint.
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      amountPaid: 0,
      invoicePayments: [],
      invoiceOverpayments: [
        { overpaymentID: "xover_cancelled", appliedAmount: 61.72, total: 200.0 },
      ],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 6172 }),
    });
    expect(mocks.startXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({
        requestPayload: expect.objectContaining({
          queueType: "ACCOUNT_CREDIT_NOTE",
          refundAmountCents: 6172,
        }),
      })
    );
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 6172,
        errorMessage: expect.stringContaining("mixed invoice"),
      }),
      CLUB_FORMAT_TEST,
    );
  });

  it("falls back to the full payment amount when cash evidence is positive but unquantifiable (#1459)", async () => {
    // Degraded payload: a non-DELETED payment record with no usable amount
    // proves cash arrived but not how much. Under-crediting silently is worse
    // than the pre-#1459 behavior, so the mint falls back to the payment's
    // full amount (the fresh getInvoice fetch always carries the amount
    // fields, so this only guards degraded shapes).
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PENDING",
      existingCredit: null,
      invoicePayments: [
        { paymentID: "xpay_no_amount", status: "AUTHORISED" },
      ],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amountCents: 12345 }),
    });
    const [alertArgs] = vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0];
    expect(alertArgs.errorMessage).not.toContain("mixed invoice");
    // The fallback is flagged: the operator is told the figures were not
    // verifiable from the payload.
    expect(alertArgs.errorMessage).toContain("could not be fully verified");
  });

  // A paid-then-cancelled booking's replayed event is old, already-settled
  // money: the cancellation flow applied its refund policy, and this pipeline
  // must neither mint a new credit nor clobber the refund bookkeeping.
  it("keeps refund state and mints nothing on a paid-then-cancelled replay (#1357)", async () => {
    mockAlreadyCancelledInboundEvent({
      paymentStatus: "PARTIALLY_REFUNDED",
      existingCredit: null,
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // Never settled is false — no credit despite cash evidence on the invoice.
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    // The identifier backfill runs, but the (PARTIALLY_)REFUNDED status is
    // never overwritten back to SUCCEEDED.
    for (const [args] of mocks.paymentUpdate.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    // The PRIMARY transaction update excludes refunded rows.
    expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: { notIn: ["REFUNDED", "PARTIALLY_REFUNDED"] },
        }),
      })
    );
  });

  // #1435: the settlement loop itself is cash-gated, not just the #1357
  // credit-minting branch — a PAID event produced by credit-note ALLOCATION
  // (the app's own bookkeeping echo) must settle nothing on the NORMAL
  // PAYMENT_PENDING path either.
  function mockPendingInternetBankingInboundEvent(params: {
    // `null` omits the payments key entirely (degraded payload shape).
    invoicePayments?: unknown[] | null;
    amountPaid?: number;
    invoiceOverpayments?: unknown[];
    /** #3979: the booking's price now; default 12345, the payment's figure. */
    finalPriceCents?: number;
    /** #3979: a refunded total already on the never-captured payment (an older fold). */
    refundedAmountCents?: number;
    /** #3979: the payment's aggregate status, when not PENDING / folded. */
    paymentStatus?: string;
    /** #3979: the invoice's total, and the credit notes Xero lists as applied. */
    invoiceTotal?: number;
    invoiceCreditNotes?: unknown[];
    /** #3979: the invoice the payment already carries; default none. */
    paymentXeroInvoiceId?: string;
  }) {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_ib_gate",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_ib_gate",
        correlationKey: "corr_ib_gate",
        payload: { resourceId: "inv_ib_gate" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_ib_gate" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_ib_gate",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    const booking = {
      id: "booking_ib_gate",
      memberId: "mem_gate",
      checkIn: new Date("2026-07-10"),
      checkOut: new Date("2026-07-12"),
      status: "PAYMENT_PENDING",
      finalPriceCents: params.finalPriceCents ?? 12345,
      discountCents: 0,
      promoAdjustmentCents: 0,
      member: {
        email: "member@example.com",
        firstName: "Alice",
        lastName: "Smith",
      },
      guests: [{ id: "guest_gate" }],
      promoRedemption: null,
    };
    mocks.paymentFindMany
      .mockResolvedValueOnce([
        { id: "pay_ib_gate", xeroInvoiceId: null, xeroInvoiceNumber: null },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_gate",
          bookingId: "booking_ib_gate",
          amountCents: 12345,
          status: "PENDING",
          source: "INTERNET_BANKING",
          reference: "BOOKING-GATE1234",
          xeroInvoiceId: null,
          xeroInvoiceNumber: null,
          booking,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_ib_gate",
          bookingId: "booking_ib_gate",
          booking: { memberId: "mem_gate" },
        },
      ]);
    mocks.paymentFindUnique.mockImplementation(async () => ({
      id: "pay_ib_gate",
      bookingId: "booking_ib_gate",
      amountCents: 12345,
      refundedAmountCents: params.refundedAmountCents ?? 0,
      changeFeeCents: 0,
      status: params.paymentStatus ?? (params.refundedAmountCents ? "PARTIALLY_REFUNDED" : "PENDING"),
      source: "INTERNET_BANKING",
      reference: "BOOKING-GATE1234",
      xeroInvoiceId: params.paymentXeroInvoiceId ?? null,
      xeroInvoiceNumber: params.paymentXeroInvoiceId ? "INV-IB-GATE" : null,
      internetBankingHoldSlots: true,
      booking,
    }));
    mocks.subscriptionFindMany.mockResolvedValue([]);
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_ib_gate",
              invoiceNumber: "INV-IB-GATE",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              ...(params.amountPaid !== undefined
                ? { amountPaid: params.amountPaid }
                : {}),
              ...(params.invoicePayments === null
                ? {}
                : {
                    payments: params.invoicePayments ?? [
                      {
                        paymentID: "xpay_ib_gate",
                        amount: 123.45,
                        invoiceNumber: "INV-IB-GATE",
                        status: "AUTHORISED",
                      },
                    ],
                  }),
              ...(params.invoiceOverpayments !== undefined
                ? { overpayments: params.invoiceOverpayments }
                : {}),
              ...(params.invoiceTotal !== undefined ? { total: params.invoiceTotal } : {}),
              ...(params.invoiceCreditNotes !== undefined ? { creditNotes: params.invoiceCreditNotes } : {}),
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });
  }

  it("does not settle the payment or booking when the PAID invoice was cleared by credit allocation (#1435)", async () => {
    mockPendingInternetBankingInboundEvent({
      amountPaid: 0,
      invoicePayments: [],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // Nothing settles anywhere in the loop: the PENDING payment and its
    // PRIMARY transaction keep their status, the booking stays
    // PAYMENT_PENDING, and no confirmation goes out — the invoice was
    // cleared by a credit note, not cash. The only writes are identifier
    // stamps (linkage, never status).
    expect(mocks.paymentTransactionCreate).not.toHaveBeenCalled();
    for (const [args] of mocks.paymentTransactionUpdateMany.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith({
      where: {
        paymentId: { in: ["pay_ib_gate"] },
        source: "INTERNET_BANKING",
        kind: "PRIMARY",
        xeroInvoiceId: null,
      },
      data: {
        xeroInvoiceId: "inv_ib_gate",
        xeroInvoiceNumber: "INV-IB-GATE",
      },
    });
    for (const [args] of mocks.paymentUpdate.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    expect(mocks.recordBookingEvent).not.toHaveBeenCalled();
    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
    // The booking is still LIVE (PAYMENT_PENDING) — an operator cleared its
    // invoice in Xero, and nothing else will ever settle or expire it, so
    // the admins are alerted instead of parking it silently.
    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        amountCents: 12345,
        errorMessage: expect.stringContaining("credit-note allocation"),
        paymentIntentId: "inv_ib_gate",
      }),
      CLUB_FORMAT_TEST,
    );
    // The skip is visible: counted in the reconcile result that lands in the
    // inbound audit metadata.
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.invoice.reconciled",
        metadata: expect.objectContaining({
          internetBankingPaymentSync: expect.objectContaining({
            matchedInternetBankingPayments: 1,
            skippedNoCashEvidencePayments: 1,
            paidInternetBankingBookings: 0,
          }),
        }),
      }),
    });
  });

  it("settles a mixed cash-plus-credit invoice on its cash evidence (#1435)", async () => {
    // Part of the invoice arrived as cash, the rest was credit-allocated:
    // Xero reports PAID with a positive amountPaid (allocations accrue to
    // amountCredited). Cash evidence present — settlement proceeds.
    mockPendingInternetBankingInboundEvent({ amountPaid: 61.72 });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_ib_gate" },
      data: {
        status: "SUCCEEDED",
        xeroInvoiceId: "inv_ib_gate",
        xeroInvoiceNumber: "INV-IB-GATE",
      },
    });
    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_gate", status: "PAYMENT_PENDING" },
      data: { status: "PAID", draftExpiresAt: null },
    });
    expect(sendBookingConfirmedEmail).toHaveBeenCalled();

    // ALP-1202: and the settle's answer says the cash was read in full.
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.invoice.reconciled",
        metadata: expect.objectContaining({ internetBankingPaymentSync: expect.objectContaining({ invoiceCashIncomplete: false }) }),
      }),
    });
  });

  it("fails the event when the PAID payload carries neither amountPaid nor payments (#1435 owner default)", async () => {
    mockPendingInternetBankingInboundEvent({ invoicePayments: null });

    // Owner-approved default: a payload that proves nothing settles nothing
    // — and instead of completing as a terminal silent skip, the event FAILS
    // into the inbound retry machinery, which re-fetches the invoice fresh
    // on every sweep. A transient payload degradation self-heals; a
    // persistent one stays loud and operator-replayable.
    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 1,
      skipped: 0,
    });

    expect(mocks.inboundUpdate).toHaveBeenCalledWith({
      where: { id: "evt_ib_gate" },
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: expect.stringContaining("cash evidence"),
      }),
    });
    // Nothing settled and nothing was stamped: the evidence was
    // indeterminate, not a confirmed allocation-only PAID.
    expect(mocks.paymentTransactionUpdateMany).not.toHaveBeenCalled();
    expect(mocks.paymentTransactionCreate).not.toHaveBeenCalled();
    expect(mocks.paymentUpdateMany).not.toHaveBeenCalled();
    for (const [args] of mocks.paymentUpdate.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
    expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.objectContaining({ invoiceId: "inv_ib_gate", matchedPayments: 1 }),
      expect.stringContaining("no readable amountPaid or payments")
    );
  });

  // An answer with neither payment field and one overpayment with $50 applied:
  // the $50 is the least that was paid, never the whole.
  describe("ALP-1224: an applied overpayment beside no payment fields is only a floor", () => {
    const degraded = { invoicePayments: null, invoiceOverpayments: [{ overpaymentID: "xover_1", appliedAmount: 50, total: 50 }] };
    const succeeded = { succeeded: 1, failed: 0 };
    /** ALP-1202: what the reconcile's own answer says of the reading. */
    const expectReadInPart = () =>
      expect(mocks.auditLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: "xero.invoice.reconciled",
          metadata: expect.objectContaining({ internetBankingPaymentSync: expect.objectContaining({ invoiceCashIncomplete: true }) }),
        }),
      });
    const review = (overrides: Record<string, unknown> = {}) => ({
      id: "review_1", bookingId: "booking_ib_cancelled", kind: "CANCELLED_BOOKING_HAND_BACK", amountCents: null, raisedAmountCents: null,
      status: "OPEN", completedAt: null, completedByMemberId: null, note: null,
      partPaymentReviewXeroPaidAt: null, partPaymentReviewXeroPaidCents: null, lateCashXeroPaymentIds: [], booking: { memberId: "mem_cancelled" },
      ...overrides,
    });

    /** A group's combined invoice, PAID with neither payment field unless `fields` gives them. A null settlement: the one it was raised for has stopped using it. */
    const mockGroupInvoice = (overpayments: unknown[], settlement: Record<string, unknown> | null, fields: Record<string, unknown> = {}) => {
      mocks.inboundFindMany.mockResolvedValue([{
        id: "evt_settle_floor", source: "webhook", eventCategory: "INVOICE", eventType: "UPDATE",
        resourceId: "inv_settle_floor", correlationKey: "corr_settle_floor", payload: { resourceId: "inv_settle_floor" },
      }]);
      mocks.processedCreate.mockResolvedValue({ id: "processed_settle_floor" });
      mocks.linkFindMany.mockResolvedValue([]);
      mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
      mocks.paymentFindMany.mockResolvedValue([]);
      mocks.subscriptionFindMany.mockResolvedValue([]);
      mocks.groupSettlementFindFirst.mockResolvedValue(settlement);
      if (!settlement) {
        mocks.linkFindFirst.mockImplementation(async ({ where }: { where: { localModel?: string } }) =>
          where.localModel === "GroupBookingSettlement" ? { localId: "settle_floor" } : null);
      }
      mocks.applyGroupSettlementFromInvoice.mockResolvedValue({ outcome: "settled", settledBookingIds: ["child_1"] });
      mocks.groupSettlementFindUnique.mockResolvedValue({
        amountCents: 5000,
        groupBooking: {
          status: "OPEN",
          organiserMember: { firstName: "Olive", lastName: "Organiser" },
          organiserBooking: { checkIn: new Date("2026-08-01T00:00:00.000Z"), checkOut: new Date("2026-08-03T00:00:00.000Z") },
        },
      });
      const getInvoice = vi.fn().mockResolvedValue({ body: { invoices: [{
        invoiceID: "inv_settle_floor", invoiceNumber: "INV-SETTLE-FLOOR", date: "2026-07-01", status: "PAID", fullyPaidOnDate: "2026-07-02",
        contact: { contactID: "contact_1" }, overpayments, lineItems: [{ accountCode: "200" }], ...fields,
      }] } });
      mocks.getAuthenticatedXeroClient.mockResolvedValue({ xero: { accountingApi: { getInvoice } }, tenantId: "tenant_1" });
    };

    it("MUTATION: a live booking is paid, its recorded figure kept, and officers are told", async () => {
      mockPendingInternetBankingInboundEvent(degraded);
      mocks.txPaymentTransactionFindMany.mockResolvedValue([
        { kind: "PRIMARY", source: "INTERNET_BANKING", status: "PENDING", amountCents: 12345, refundedAmountCents: 0 },
      ]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
        where: { id: "booking_ib_gate", status: "PAYMENT_PENDING" },
        data: { status: "PAID", draftExpiresAt: null },
      });
      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).not.toHaveProperty("amountCents");
      expect(sendAdminBankTransferSettlementFigureAlert).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0][0]).toMatchObject({ keptReason: "cash-incomplete", recordedCents: 12345 });
      expectReadInPart();
    });

    it("MUTATION: a cancelled booking is credited the same $50, and the alert says it is unverified", async () => {
      mockAlreadyCancelledInboundEvent({ ...degraded, paymentStatus: "PENDING", existingCredit: null });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(mocks.memberCreditCreate).toHaveBeenCalledExactlyOnceWith({ data: expect.objectContaining({ amountCents: 5000 }) });
      expect(vi.mocked(sendAdminPaymentFailureAlert).mock.calls[0][0].errorMessage).toContain("could not be fully verified");
      expectReadInPart();
    });

    // The receipt on record is a refund appeal's ceiling: an officer decides it (`INV-PAY-125`).
    it("MUTATION: a cancelled booking's recorded receipt is kept, not cut to the $50", async () => {
      mockAlreadyCancelledInboundEvent({ ...degraded, paymentStatus: "PENDING", existingCredit: null });
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      const settled = mocks.paymentTransactionUpdateMany.mock.calls.map(([args]) => args.data).filter((data) => data.status === "SUCCEEDED");
      expect(settled).toHaveLength(1);
      expect(settled[0]).not.toHaveProperty("amountCents");
    });

    it("MUTATION: an organisation is owed the same $50, on a task that names no Xero payments", async () => {
      mockAlreadyCancelledInboundEvent({ ...degraded, paymentStatus: "PENDING", existingCredit: null, owner: "organisation" });
      mocks.manualRefundTaskCreate.mockResolvedValueOnce({ id: "hand-back-school" });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(mocks.manualRefundTaskCreate).toHaveBeenCalledExactlyOnceWith({
        data: expect.objectContaining({ amountCents: 5000, lateCashXeroPaymentIds: [] }),
        select: { id: true },
      });
    });

    it("MUTATION: later cash is not owed on it: the next full reading decides", async () => {
      mockAlreadyCancelledInboundEvent({
        ...degraded,
        paymentStatus: "SUCCEEDED",
        existingCredit: { id: "credit_existing" },
        settleRows: [{ kind: "PRIMARY", source: "INTERNET_BANKING", status: "SUCCEEDED", reason: "xero_invoice_paid_reconciliation", amountCents: 12345, refundedAmountCents: 0 }],
      });
      mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: 2000 } });
      mocks.manualRefundTaskCreate.mockResolvedValueOnce({ id: "hand-back-later" });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(mocks.manualRefundTaskCreate).not.toHaveBeenCalled();
      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expectReadInPart();
    });

    it("MUTATION: an open review notes the $50 without naming its Xero payments", async () => {
      mockAlreadyCancelledInboundEvent({ ...degraded, paymentStatus: "PENDING", existingCredit: null, paymentXeroInvoiceId: "inv_ib_cancelled" });
      mocks.manualRefundTaskFindUnique.mockResolvedValue(review());
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(mocks.manualRefundTaskUpdateMany).toHaveBeenCalledWith({
        where: { id: "review_1", status: "OPEN", partPaymentReviewXeroPaidAt: null },
        data: expect.objectContaining({ partPaymentReviewXeroPaidCents: 5000, lateCashXeroPaymentIds: [] }),
      });
      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    });

    it("MUTATION: a closed review noted before is not put back on the queue by it", async () => {
      mockAlreadyCancelledInboundEvent({ ...degraded, paymentStatus: "PENDING", existingCredit: null, paymentXeroInvoiceId: "inv_ib_cancelled" });
      mocks.manualRefundTaskFindUnique.mockResolvedValue(review({
        status: "DISMISSED", completedAt: new Date("2026-06-20T00:00:00.000Z"), completedByMemberId: "treasurer_1",
        partPaymentReviewXeroPaidAt: new Date("2026-06-19T00:00:00.000Z"), partPaymentReviewXeroPaidCents: 2000,
      }));
      mocks.manualRefundTaskUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(mocks.manualRefundTaskUpdateMany).not.toHaveBeenCalled();
      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
    });

    it("MUTATION: a group is not settled on it, and officers are told the amount could not be read", async () => {
      mockGroupInvoice(degraded.invoiceOverpayments, { id: "settle_floor", status: "PENDING" });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(mocks.applyGroupSettlementFromInvoice).not.toHaveBeenCalled();
      expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining("could not be read exactly (at least $50.00)") }),
        CLUB_FORMAT_TEST,
      );
    });

    // Money may be sitting on an invoice no settlement is waiting for, so an answer
    // that proves nothing is read again (`INV-PAY-026`), never dropped without a word.
    const zeroApplied = [{ overpaymentID: "xover_zero", appliedAmount: 0 }];
    const groupInvoices: [string, Record<string, unknown> | null][] = [
      ["its settlement stopped using", null],
      ["a card had already settled", { id: "settle_floor", status: "SUCCEEDED", stripePaymentIntentId: "pi_group" }],
      ["is still to settle its group", { id: "settle_floor", status: "PENDING", stripePaymentIntentId: null }],
    ];
    it.each(groupInvoices)("MUTATION: a group invoice %s fails its event when no cash was read, to be read again", async (_name, settlement) => {
      mockGroupInvoice(zeroApplied, settlement);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 0, failed: 1 });

      expect(mocks.applyGroupSettlementFromInvoice).not.toHaveBeenCalled();
      expect(mocks.inboundUpdate).toHaveBeenCalledWith({
        where: { id: "evt_settle_floor" },
        data: expect.objectContaining({ status: "FAILED", errorMessage: expect.stringContaining("group settlement settle_floor without cash evidence") }),
      });
    });

    // ALP-1287: Xero gave a paid total the app cannot read, so an empty payment list proves nothing.
    it.each(groupInvoices)("MUTATION: a group invoice %s fails its event on a paid total that cannot be read", async (_name, settlement) => {
      mockGroupInvoice([], settlement, { amountPaid: "50", payments: [] });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 0, failed: 1 });

      expect(mocks.applyGroupSettlementFromInvoice).not.toHaveBeenCalled();
      expect(mocks.inboundUpdate).toHaveBeenCalledWith({
        where: { id: "evt_settle_floor" },
        data: expect.objectContaining({ status: "FAILED", errorMessage: expect.stringContaining("group settlement settle_floor without cash evidence") }),
      });
    });

    it.each([
      ["its settlement stopped using", null, "after the settlement stopped using it"],
      ["a card had already settled", { id: "settle_floor", status: "SUCCEEDED", stripePaymentIntentId: "pi_group" }, "already been settled by card"],
    ])("a group invoice %s still tells officers of the money that was read", async (_name, settlement, message) => {
      mockGroupInvoice(degraded.invoiceOverpayments, settlement);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
        expect.objectContaining({ errorMessage: expect.stringContaining(message) }),
        CLUB_FORMAT_TEST,
      );
    });

    it("MUTATION: a group this same invoice already settled has nothing to read again", async () => {
      mockGroupInvoice(zeroApplied, { id: "settle_floor", status: "SUCCEEDED", stripePaymentIntentId: null });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject(succeeded);

      expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    // Read as cash it would credit the whole booking: a $0 document proves none (`INV-PAY-025`).
    const unreadableTotal = { amountPaid: "0.00" as unknown as number };
    it.each([
      ["an overpayment applied at zero beside no payment fields", { invoicePayments: null, invoiceOverpayments: zeroApplied }],
      ["an overpayment applied at zero beside a paid total that cannot be read", { ...unreadableTotal, invoicePayments: null, invoiceOverpayments: zeroApplied }],
      ["the same with an empty payment list", { ...unreadableTotal, invoicePayments: [], invoiceOverpayments: zeroApplied }],
      ["a paid total that cannot be read and an empty payment list (ALP-1287)", { ...unreadableTotal, invoicePayments: [] }],
    ])("MUTATION: %s credits nothing: the event fails, to be read again", async (_name, fields) => {
      mockAlreadyCancelledInboundEvent({ ...fields, paymentStatus: "PENDING", existingCredit: null });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 0, failed: 1 });

      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expect(mocks.paymentTransactionUpdateMany).not.toHaveBeenCalled();
      expect(mocks.inboundUpdate).toHaveBeenCalledWith({
        where: { id: "evt_ib_cancelled" },
        data: expect.objectContaining({ status: "FAILED", errorMessage: expect.stringContaining("cash evidence") }),
      });
    });
  });

  it("settles when the invoice was cleared by an operator-applied overpayment (#1435)", async () => {
    // Real member money reconciled Xero-side as an Overpayment and allocated
    // to the invoice: amountPaid stays 0 (allocations accrue to
    // amountCredited), but the overpayments collection is present. The app
    // holds no allocation of its own on this invoice (#5204), so this is not
    // spent member credit and can never be the clearing-note echo — it must
    // settle.
    mockPendingInternetBankingInboundEvent({
      amountPaid: 0,
      invoicePayments: [],
      invoiceOverpayments: [{ overpaymentID: "xover_1", total: 123.45 }],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.bookingUpdateMany).toHaveBeenCalledWith({
      where: { id: "booking_ib_gate", status: "PAYMENT_PENDING" },
      data: { status: "PAID", draftExpiresAt: null },
    });
    expect(sendBookingConfirmedEmail).toHaveBeenCalled();
    // #3979: the overpayment carries no applied amount, so its cash cannot be
    // read exactly: the settle keeps the recorded figure and says so, in its
    // own alert, never the "Payment Failed" mail.
    expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    expect(sendAdminBankTransferSettlementFigureAlert).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0][0]).toMatchObject({
      keptReason: "cash-incomplete",
      recordedCents: 12345,
    });
    // ALP-1202: and the settle's answer says only part of the cash could be read.
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "xero.invoice.reconciled",
        metadata: expect.objectContaining({ internetBankingPaymentSync: expect.objectContaining({ invoiceCashIncomplete: true }) }),
      }),
    });
    // The primary-invoice link records the allocation for the settled-cash audit.
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "PRIMARY_INVOICE",
        metadata: { overpaymentOrPrepaymentAllocations: 1 },
        mergeMetadata: true,
      }),
    );
  });

  // #5204: overpayment-backed credit the member spent sits on the invoice as
  // an overpayment allocation, exactly as the operator's above does. It is
  // credit, not a receipt.
  describe("the app's own overpayment allocation (#5204)", () => {
    const spentCredit = (cents: number) => {
      mocks.appCashPaymentFindMany.mockResolvedValue([{ bookingId: "booking_ib_gate" }]);
      mocks.appCashSliceFindMany.mockResolvedValue([
        { heldCents: cents, returningCents: 0, xeroCashCredit: { xeroDocumentId: "xover_1" } },
      ]);
    };

    it("does not settle an invoice only the app's own overpayment allocation cleared", async () => {
      spentCredit(12345);
      mockPendingInternetBankingInboundEvent({
        amountPaid: 0,
        invoicePayments: [],
        invoiceOverpayments: [{ overpaymentID: "xover_1", appliedAmount: 123.45, total: 500 }],
      });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.appCashPaymentFindMany).toHaveBeenCalledWith({ where: { xeroInvoiceId: "inv_ib_gate" }, select: { bookingId: true } });
      expect(mocks.appCashSliceFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { appliedToBookingId: { in: ["booking_ib_gate"] } } }),
      );
      expect(mocks.paymentTransactionCreate).not.toHaveBeenCalled();
      for (const [args] of mocks.paymentTransactionUpdateMany.mock.calls) {
        expect(args.data.status).toBeUndefined();
      }
      expect(mocks.bookingUpdate).not.toHaveBeenCalled();
      expect(mocks.memberCreditCreate).not.toHaveBeenCalled();
      expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
      expect(mocks.auditLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: "xero.invoice.reconciled",
          metadata: expect.objectContaining({
            internetBankingPaymentSync: expect.objectContaining({ skippedNoCashEvidencePayments: 1, paidInternetBankingBookings: 0 }),
          }),
        }),
      });
    });

    it("MUTATION: ALP-1202: settles nothing on the app's own credit with no applied amount, and its answer says the cash was not read in full", async () => {
      spentCredit(12345);
      mockPendingInternetBankingInboundEvent({
        amountPaid: 0,
        invoicePayments: [],
        invoiceOverpayments: [{ overpaymentID: "xover_1", total: 500 }],
      });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.bookingUpdate).not.toHaveBeenCalled();
      expect(mocks.auditLogCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          action: "xero.invoice.reconciled",
          metadata: expect.objectContaining({
            internetBankingPaymentSync: expect.objectContaining({ skippedNoCashEvidencePayments: 1, invoiceCashIncomplete: true }),
          }),
        }),
      });
    });

    describe("the invoices a cycle read only in part, by number (ALP-1342)", () => {
      const event = (id: string) => ({
        id, source: "webhook", eventCategory: "INVOICE", eventType: "UPDATE", resourceId: "inv_ib_gate", correlationKey: `corr_${id}`, payload: { resourceId: "inv_ib_gate" },
      });
      const cycle = () => runXeroInboundReconciliationCycle({ yearEndMonth: 3, seasonYear: 2026, includeContactReconciliation: false, includeDeletedPaymentRecheck: false });
      /** Xero's reading of the invoice, cleared by credit the app spent, whose applied amount it gives or leaves out. */
      const reading = (appliedAmount?: number) => ({
        body: { invoices: [{
          invoiceID: "inv_ib_gate", invoiceNumber: "INV-IB-GATE", date: "2026-07-01", status: "PAID", fullyPaidOnDate: "2026-07-02", contact: { contactID: "contact_1" },
          amountPaid: 0, payments: [], overpayments: [{ overpaymentID: "xover_1", total: 500, ...(appliedAmount === undefined ? {} : { appliedAmount }) }],
        }] },
      });
      const arrange = (events: string[], changedInvoiceIds: string[], readings: ReturnType<typeof reading>[]) => {
        spentCredit(12345);
        mocks.processedCreate.mockResolvedValue({ id: "processed" });
        mocks.inboundFindMany.mockResolvedValue(events.map(event));
        mocks.linkFindMany.mockResolvedValue([]);
        mocks.paymentFindMany.mockResolvedValue([]);
        mocks.subscriptionFindMany.mockResolvedValue([]);
        mocks.refreshAllMembershipStatuses.mockResolvedValue({ changedInvoiceIds, updated: 0, errors: 0 });
        const getInvoice = vi.fn();
        for (const next of readings) getInvoice.mockResolvedValueOnce(next);
        mocks.getAuthenticatedXeroClient.mockResolvedValue({ xero: { accountingApi: { getInvoice } }, tenantId: "tenant_1" });
      };

      it.each([
        { name: "a stored event", events: ["evt_1"], changed: [] },
        { name: "the incremental invoice check", events: [], changed: ["inv_ib_gate"] },
      ])("MUTATION: names the invoice $name read in part, and not one it read in full", async ({ events, changed }) => {
        arrange(events, changed, [reading()]);
        await expect(cycle()).resolves.toMatchObject({ partReadInvoiceNumbers: ["INV-IB-GATE"] });

        arrange(events, changed, [reading(123.45)]);
        await expect(cycle()).resolves.toMatchObject({ partReadInvoiceNumbers: [] });
      });

      it("MUTATION: counts an invoice read in part twice once, and its last reading is the one that stands", async () => {
        arrange(["evt_1", "evt_2"], [], [reading(), reading()]);
        await expect(cycle()).resolves.toMatchObject({ inbound: { succeeded: 2 }, partReadInvoiceNumbers: ["INV-IB-GATE"] });

        arrange(["evt_1"], ["inv_ib_gate"], [reading(), reading(123.45)]);
        await expect(cycle()).resolves.toMatchObject({ inbound: { succeeded: 1 }, invoiceReconciliation: { succeeded: 1 }, partReadInvoiceNumbers: [] });
      });
    });

    it("records the transfer alone as the receipt when spent credit covers the rest of the invoice", async () => {
      // $123.45 booking: $23.45 of overpayment-backed credit spent, $100.00 transferred.
      spentCredit(2345);
      mockPendingInternetBankingInboundEvent({
        amountPaid: 100.0,
        invoicePayments: [{ paymentID: "xpay_ib_gate", amount: 100.0, status: "AUTHORISED" }],
        invoiceOverpayments: [{ overpaymentID: "xover_1", appliedAmount: 23.45, total: 500 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([
        { kind: "PRIMARY", source: "INTERNET_BANKING", status: "PENDING", amountCents: 12345, refundedAmountCents: 0 },
      ]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ paymentId: "pay_ib_gate", kind: "PRIMARY", source: "INTERNET_BANKING" }),
          data: expect.objectContaining({ status: "SUCCEEDED", amountCents: 10000 }),
        }),
      );
    });

    // ALP-1131: the slices are read on both sides of the invoice, and the larger answer comes off.
    it.each([
      { name: "a return that finished while the invoice was read", before: 2345, now: 0 },
      { name: "a spend that landed while the invoice was read", before: 0, now: 2345 },
    ])("MUTATION LARGER READING: $name is still the app's own, never cash", async ({ before, now }) => {
      const reading = (cents: number) => [{ heldCents: 0, returningCents: cents, xeroCashCredit: { xeroDocumentId: "xover_1" } }];
      mockPendingInternetBankingInboundEvent({
        amountPaid: 100.0,
        invoicePayments: [{ paymentID: "xpay_ib_gate", amount: 100.0, status: "AUTHORISED" }],
        invoiceOverpayments: [{ overpaymentID: "xover_1", appliedAmount: 23.45, total: 500 }],
      });
      mocks.appCashPaymentFindMany.mockResolvedValue([{ bookingId: "booking_ib_gate" }]);
      mocks.appCashSliceFindMany.mockResolvedValueOnce(reading(before)).mockResolvedValueOnce(reading(now));
      mocks.txPaymentTransactionFindMany.mockResolvedValue([
        { kind: "PRIMARY", source: "INTERNET_BANKING", status: "PENDING", amountCents: 12345, refundedAmountCents: 0 },
      ]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.appCashSliceFindMany).toHaveBeenCalledTimes(2);
      expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ status: "SUCCEEDED", amountCents: 10000 }) }),
      );
    });

    it("reads its own allocations once, before the invoice, and not again when the invoice lists no overpayment or prepayment", async () => {
      mockPendingInternetBankingInboundEvent({ amountPaid: 123.45 });
      const { xero } = await mocks.getAuthenticatedXeroClient();

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      // The invoice's contents are not known yet, so the read cannot be skipped.
      expect(mocks.appCashPaymentFindMany).toHaveBeenCalledTimes(1);
      expect(mocks.appCashPaymentFindMany.mock.invocationCallOrder[0]).toBeLessThan(xero.accountingApi.getInvoice.mock.invocationCallOrder[0]);
      expect(mocks.appCashSliceFindMany).not.toHaveBeenCalled();
    });
  });

  it("clears the primary-invoice allocation count once Xero lists none, so the audit judges the receipt again (#4095 item 9)", async () => {
    mockPendingInternetBankingInboundEvent({ amountPaid: 123.45 });

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    // Written as none, merged over whatever an earlier sync recorded.
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        role: "PRIMARY_INVOICE",
        metadata: { overpaymentOrPrepaymentAllocations: 0 },
        mergeMetadata: true,
      }),
    );
  });

  // #3979 (`INV-PAY-125`): the receipt is the cash the paid invoice collected.
  describe("settles from the invoice's cash (#3979)", () => {
    const primaryRow = (overrides: Record<string, unknown> = {}) => ({
      kind: "PRIMARY",
      source: "INTERNET_BANKING",
      status: "PENDING",
      amountCents: 12345,
      refundedAmountCents: 0,
      ...overrides,
    });

    it("records the cash on the PRIMARY row and the payment when the booking was re-priced before its invoice", async () => {
      // Booked at $123.45, cut to $100.00 while the invoice was pending, the
      // invoice raised at $100.00 and paid in full.
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 10000,
        amountPaid: 100.0,
        invoicePayments: [{ paymentID: "xpay_ib_gate", amount: 100.0, status: "AUTHORISED" }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ paymentId: "pay_ib_gate", kind: "PRIMARY", source: "INTERNET_BANKING" }),
          data: expect.objectContaining({ status: "SUCCEEDED", amountCents: 10000 }),
        }),
      );
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: { amountCents: 10000, refundedAmountCents: 0 },
      });
      // What the member was told they paid is the cash.
      expect(mocks.recordBookingEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: "MEMBER_PAID", amountCents: 10000 }),
      );
      // The cash is what the booking owes: nothing to alert.
      expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("writes no amount when the stored figure already is the cash", async () => {
      mockPendingInternetBankingInboundEvent({ amountPaid: 123.45 });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      const [primaryWrite] = mocks.paymentTransactionUpdateMany.mock.calls[0];
      expect(primaryWrite.data).not.toHaveProperty("amountCents");
      for (const [args] of mocks.paymentUpdate.mock.calls) {
        expect(args.data).not.toHaveProperty("amountCents");
      }
      expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("mints a missing PRIMARY row at the cash", async () => {
      mockPendingInternetBankingInboundEvent({ finalPriceCents: 10000, amountPaid: 100.0 });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 0 });
      const findFirst = vi.fn().mockResolvedValue(null);
      const defaultTx = mocks.transaction.getMockImplementation()!;
      mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
        defaultTx(async (tx: unknown) => {
          const client = tx as { paymentTransaction: Record<string, unknown> };
          client.paymentTransaction.findFirst = findFirst;
          return callback(client);
        }),
      );

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({ kind: "PRIMARY", status: "SUCCEEDED", amountCents: 10000 }),
      });
    });

    it("decides no amount again on a replay: a captured PRIMARY row keeps its figure", async () => {
      mockPendingInternetBankingInboundEvent({ finalPriceCents: 10000, amountPaid: 100.0 });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow({ status: "SUCCEEDED" })]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      const [primaryWrite] = mocks.paymentTransactionUpdateMany.mock.calls[0];
      expect(primaryWrite.data).not.toHaveProperty("amountCents");
      for (const [args] of mocks.paymentUpdate.mock.calls) {
        expect(args.data).not.toHaveProperty("amountCents");
      }
      expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("keeps the stored figure and alerts when an older credit note already folded into the payment", async () => {
      // A pre-#3979 note was counted as refunded on the never-captured payment:
      // writing the cash as well would count the reduction twice.
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 10000,
        amountPaid: 100.0,
        refundedAmountCents: 2345,
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      const [primaryWrite] = mocks.paymentTransactionUpdateMany.mock.calls[0];
      expect(primaryWrite.data).not.toHaveProperty("amountCents");
      for (const [args] of mocks.paymentUpdate.mock.calls) {
        expect(args.data).not.toHaveProperty("amountCents");
      }
      expect(sendAdminBankTransferSettlementFigureAlert).toHaveBeenCalledTimes(1);
      const [alert] = vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0];
      expect(alert).toMatchObject({ keptReason: "folded-refund", recordedCents: 12345, cashCents: 10000 });
      // The durable admin-only marker committed with the receipt, and the
      // alert's send is recorded on it.
      expect(mocks.txBookingEventCreate).toHaveBeenCalledWith({
        data: expect.objectContaining({
          bookingId: "booking_ib_gate",
          type: "CANCELLED",
          snapshot: expect.objectContaining({ kind: "ib_settlement_figure_check", refusal: "folded-refund", alertSentAt: null }),
        }),
        select: { id: true },
      });
      expect(mocks.bookingEventUpdate).toHaveBeenCalledWith({
        where: { id: "marker-3979" },
        data: { snapshot: expect.objectContaining({ alertSentAt: expect.any(String) }) },
      });
    });

    it("records the cash as the receipt and the cash plus another capture as the payment's figure", async () => {
      // An addition captured by card beside the bank-transfer primary: the
      // payment's figure is what the ledger projects from both rows.
      mockPendingInternetBankingInboundEvent({ finalPriceCents: 10000, amountPaid: 100.0 });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([
        primaryRow(),
        { kind: "ADDITIONAL", source: "STRIPE", status: "SUCCEEDED", amountCents: 500, refundedAmountCents: 0 },
      ]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).toMatchObject({ amountCents: 10000 });
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: { amountCents: 10500, refundedAmountCents: 0 },
      });
      expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("records the cash but alerts when it disagrees with what the booking owes", async () => {
      // An operator wrote $23.45 of the invoice off in Xero: the cash is $100.00
      // against $123.45 owed.
      mockPendingInternetBankingInboundEvent({ amountPaid: 100.0 });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: { amountCents: 10000, refundedAmountCents: 0 },
      });
      expect(sendAdminBankTransferSettlementFigureAlert).toHaveBeenCalledTimes(1);
      const [alert] = vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0];
      expect(alert).toMatchObject({ keptReason: null, owed: "underpaid", cashCents: 10000, owedCents: 12345 });
      expect(sendAdminPaymentFailureAlert).not.toHaveBeenCalled();
    });

    it("keeps the stored figure when a refund-worded modification note is applied to the invoice, so a later sync cannot count it twice (#3979 review D)", async () => {
      // $123.45 invoiced, a $23.45 note worded as a bank-transfer refund applied
      // to it before payment but not yet synced, $100.00 paid.
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 10000,
        amountPaid: 100.0,
        invoiceTotal: 123.45,
        invoiceCreditNotes: [{ creditNoteID: "cn_refund", appliedAmount: 23.45 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txOperationFindMany.mockResolvedValue([
        { xeroObjectId: "cn_refund", localModel: "BookingModification", requestPayload: { refundMethod: "internet-banking" } },
      ]);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).not.toHaveProperty("amountCents");
      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).not.toHaveProperty("reason");
      expect(vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0][0]).toMatchObject({
        keptReason: "refund-note-applied",
      });
    });

    it("clears an older correction fold the invoice's correction notes exactly explain, and records the cash (#3979 review A)", async () => {
      // $123.45 invoiced, a $23.45 invoice correction counted as refunded before
      // this change, $100.00 paid.
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 10000,
        amountPaid: 100.0,
        refundedAmountCents: 2345,
        invoiceTotal: 123.45,
        invoiceCreditNotes: [{ creditNoteID: "cn_correction", appliedAmount: 23.45 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txOperationFindMany.mockResolvedValue([
        { xeroObjectId: "cn_correction", localModel: "BookingModification", requestPayload: { noteWording: "invoice-correction" } },
      ]);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).toMatchObject({
        amountCents: 10000,
        reason: "xero_invoice_paid_cash",
      });
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: { amountCents: 10000, refundedAmountCents: 0 },
      });
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: expect.objectContaining({ status: "SUCCEEDED" }),
      });
      expect(sendAdminBankTransferSettlementFigureAlert).not.toHaveBeenCalled();
    });

    /**
     * $123.45 invoiced, a $23.45 invoice correction applied and synced, $100.00
     * paid plus an overpayment Xero gives no applied amount for: the cash is
     * incomplete, so the settle keeps the stored figure. The recount after the
     * commit (#4095 review, item 2: the inbound recount with no note being
     * synced) fails on its own read of the payment. The helper's queued reads
     * are answered by shape instead, so that read never takes one meant for a
     * later reader. Returns the recount's reads.
     */
    async function arrangeKeptSettleWhoseRecountFails(): Promise<unknown[]> {
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 10000,
        amountPaid: 100.0,
        invoiceTotal: 123.45,
        invoiceCreditNotes: [{ creditNoteID: "cn_correction", appliedAmount: 23.45 }],
        invoiceOverpayments: [{ overpaymentID: "xover_4095", total: 5 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txOperationFindMany.mockResolvedValue([
        { xeroObjectId: "cn_correction", localModel: "BookingModification", requestPayload: { noteWording: "invoice-correction" } },
      ]);
      const linkRead = await mocks.paymentFindMany();
      const settleRead = await mocks.paymentFindMany();
      const ownerRead = await mocks.paymentFindMany();
      mocks.paymentFindMany.mockClear();
      const recountReads: unknown[] = [];
      mocks.paymentFindMany.mockImplementation(async (args: { include?: unknown; select?: { updatedAt?: boolean; xeroInvoiceNumber?: boolean } }) => {
        if (args?.select?.updatedAt) {
          recountReads.push(args);
          throw new Error("database went away");
        }
        if (args?.include) return settleRead;
        return args?.select?.xeroInvoiceNumber ? linkRead : ownerRead;
      });
      return recountReads;
    }

    it("MUTATION: the incremental invoice reconciliation alerts a person about an invoice whose kept settle left its recount unwritten, and reports it failed (#4095 review, item 3 and L2)", async () => {
      const recountReads = await arrangeKeptSettleWhoseRecountFails();

      const result = await runIncrementalInvoiceReconciliation({
        membershipReconciliation: { changedInvoiceIds: ["inv_ib_gate"] } as never,
      });

      expect(recountReads).toHaveLength(1);
      expect(result).toMatchObject({
        processed: 1,
        succeeded: 0,
        failed: 1,
        errorDetails: [{ invoiceId: "inv_ib_gate", error: expect.stringContaining("correction note(s) cn_correction could not be recounted") }],
      });
      // Nothing retries it (the membership cursor has moved on, and no caller
      // reads `failed`), so a person is told.
      expect(xeroSyncErrorAlert.notifyXeroSyncError).toHaveBeenCalledTimes(1);
      expect(xeroSyncErrorAlert.notifyXeroSyncError).toHaveBeenCalledWith({
        errorType: "refund-ledger-divergence",
        operation: "incremental-invoice-reconciliation:recount:inv_ib_gate",
        errorMessage: expect.stringMatching(/correction note\(s\) cn_correction could not be recounted.*Nothing retries it on its own/),
      });
    });

    it("MUTATION: a run with two invoices left unrecounted reports both failed and sends one alert naming both, because the hourly alert limit would drop a second (#4095, PR #4437 review round 3, L1)", async () => {
      await arrangeKeptSettleWhoseRecountFails();
      // The second invoice reads the same links as the first.
      mocks.linkFindMany
        .mockResolvedValueOnce([{ localModel: "Payment", localId: "pay_ib_gate", xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE" }])
        .mockResolvedValueOnce([]);

      const result = await runIncrementalInvoiceReconciliation({
        membershipReconciliation: { changedInvoiceIds: ["inv_ib_gate", "inv_ib_gate"] } as never,
      });

      expect(result).toMatchObject({ processed: 2, succeeded: 0, failed: 2 });
      expect(xeroSyncErrorAlert.notifyXeroSyncError).toHaveBeenCalledTimes(1);
      expect(xeroSyncErrorAlert.notifyXeroSyncError).toHaveBeenCalledWith(expect.objectContaining({
        operation: "incremental-invoice-reconciliation:recount:inv_ib_gate,inv_ib_gate",
      }));
    });

    it("recounts an applied correction after a kept settle, and fails the event when the recount could not run, so it is retried (#4095 items 5 and 12)", async () => {
      const recountReads = await arrangeKeptSettleWhoseRecountFails();

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 0, failed: 1 });

      // The settle committed and kept the stored figure first.
      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).not.toHaveProperty("amountCents");
      expect(vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0][0]).toMatchObject({ keptReason: "cash-incomplete" });
      expect(recountReads).toEqual([expect.objectContaining({ where: { id: { in: ["pay_ib_gate"] } } })]);
      expect(mocks.inboundUpdate).toHaveBeenCalledWith({
        where: { id: "evt_ib_gate" },
        data: expect.objectContaining({
          status: "FAILED",
          errorMessage: expect.stringContaining("correction note(s) cn_correction could not be recounted"),
        }),
      });
      // The stored event is retried, so no person is alerted.
      expect(xeroSyncErrorAlert.notifyXeroSyncError).not.toHaveBeenCalled();
    });

    it("keeps a fold the invoice's correction notes do not exactly explain (#3979 review A)", async () => {
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 10000,
        amountPaid: 100.0,
        refundedAmountCents: 3000,
        invoiceTotal: 123.45,
        invoiceCreditNotes: [{ creditNoteID: "cn_correction", appliedAmount: 23.45 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txOperationFindMany.mockResolvedValue([
        { xeroObjectId: "cn_correction", localModel: "BookingModification", requestPayload: { noteWording: "invoice-correction" } },
      ]);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).not.toHaveProperty("amountCents");
      expect(vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0][0]).toMatchObject({
        keptReason: "folded-refund",
      });
    });

    it("projects the payment's status from its rows: a card refunded before the switch leaves it part refunded, never REFUNDED (#3979 review B)", async () => {
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 10000,
        amountPaid: 100.0,
        refundedAmountCents: 12345,
        paymentStatus: "REFUNDED",
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([
        { kind: "PRIMARY", source: "STRIPE", status: "REFUNDED", amountCents: 12345, refundedAmountCents: 12345 },
        primaryRow(),
      ]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: { amountCents: 22345, refundedAmountCents: 12345 },
      });
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: expect.objectContaining({ status: "PARTIALLY_REFUNDED" }),
      });
    });

    it("never counts the member's own applied credit as a mixed invoice (#3979 review I)", async () => {
      // A $123.45 invoice, $23.45 of it the member's account credit applied as a
      // credit note, $100.00 paid in cash.
      mockPendingInternetBankingInboundEvent({
        amountPaid: 100.0,
        invoiceTotal: 123.45,
        invoiceCreditNotes: [{ creditNoteID: "cn_member_credit", appliedAmount: 23.45 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow({ amountCents: 10000 })]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.memberCreditFindMany.mockResolvedValue([{ xeroCreditNoteId: "cn_member_credit" }]);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).toMatchObject({ reason: "xero_invoice_paid_cash" });
    });

    it("MUTATION: touches the payment at the transition even when it keeps the figure and changes nothing on it, so a racing repair's claim fails (#3979 final review)", async () => {
      // Already linked to the invoice and reading SUCCEEDED, the receipt not yet
      // captured; the cash cannot be read exactly, so the figure is kept.
      mockPendingInternetBankingInboundEvent({
        amountPaid: 0,
        invoicePayments: [],
        invoiceOverpayments: [{ overpaymentID: "xover_1", total: 123.45 }],
        paymentStatus: "SUCCEEDED",
        paymentXeroInvoiceId: "inv_ib_gate",
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      // The settle's own write (the invoice stamper above it never writes a status).
      expect(mocks.paymentUpdate).toHaveBeenCalledWith({
        where: { id: "pay_ib_gate" },
        data: expect.objectContaining({ status: "SUCCEEDED", xeroInvoiceId: "inv_ib_gate" }),
      });
    });

    it("MUTATION: reads an edit's account credit applied to this invoice as the member's own credit, never a refund-worded note (#3979 final review)", async () => {
      // Booking A's $80 reduction kept as account credit, spent on this
      // booking's $300 invoice; this booking cut by $50 before its invoice; the
      // member pays $170.
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 25000,
        amountPaid: 170.0,
        invoiceTotal: 250.0,
        invoiceCreditNotes: [{ creditNoteID: "cn_edit_credit", appliedAmount: 80.0 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow({ amountCents: 22000 })]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txOperationFindMany.mockResolvedValue([
        {
          xeroObjectId: "cn_edit_credit",
          localModel: "BookingModification",
          queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE",
          requestPayload: { queueType: "MODIFICATION_ACCOUNT_CREDIT_NOTE", refundAmountCents: 8000 },
        },
      ]);
      mocks.memberCreditFindMany.mockResolvedValue([{ xeroCreditNoteId: "cn_edit_credit" }]);
      mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: -8000 } });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).toMatchObject({
        amountCents: 17000,
        reason: "xero_invoice_paid_cash",
      });
      expect(sendAdminBankTransferSettlementFigureAlert).not.toHaveBeenCalled();
    });

    it("MUTATION: the member's own credit wins over any note kind, even an older account-credit note whose operation names no queue type (#3979 final review)", async () => {
      mockPendingInternetBankingInboundEvent({
        finalPriceCents: 25000,
        amountPaid: 170.0,
        invoiceTotal: 250.0,
        invoiceCreditNotes: [{ creditNoteID: "cn_edit_credit", appliedAmount: 80.0 }],
      });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow({ amountCents: 22000 })]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txOperationFindMany.mockResolvedValue([
        { xeroObjectId: "cn_edit_credit", localModel: "BookingModification", queueType: null, requestPayload: { refundAmountCents: 8000 } },
      ]);
      mocks.memberCreditFindMany.mockResolvedValue([{ xeroCreditNoteId: "cn_edit_credit" }]);
      mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: -8000 } });

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).toMatchObject({ amountCents: 17000 });
    });

    it("does not alert a shortfall the booking's supplementary invoice explains (INV-PAY-047)", async () => {
      // The price was raised after the invoice: the increase sits on its own
      // supplementary invoice, which this one never collected.
      mockPendingInternetBankingInboundEvent({ finalPriceCents: 15000, amountPaid: 123.45 });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txBookingModificationFindMany.mockResolvedValue([{ id: "mod_up", priceDiffCents: 2655, changeFeeCents: 0 }]);
      mocks.txLinkFindMany.mockResolvedValue([{ localId: "mod_up" }]);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(mocks.paymentTransactionUpdateMany.mock.calls[0][0].data).not.toHaveProperty("amountCents");
      expect(sendAdminBankTransferSettlementFigureAlert).not.toHaveBeenCalled();
      expect(mocks.txBookingEventCreate).not.toHaveBeenCalled();
    });

    it("still alerts a shortfall larger than the supplementary invoice bills (#3979 review N)", async () => {
      mockPendingInternetBankingInboundEvent({ finalPriceCents: 15000, amountPaid: 100.0 });
      mocks.txPaymentTransactionFindMany.mockResolvedValue([primaryRow()]);
      mocks.paymentTransactionUpdateMany.mockResolvedValue({ count: 1 });
      mocks.txBookingModificationFindMany.mockResolvedValue([{ id: "mod_up", priceDiffCents: 2655, changeFeeCents: 0 }]);
      mocks.txLinkFindMany.mockResolvedValue([{ localId: "mod_up" }]);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(sendAdminBankTransferSettlementFigureAlert).toHaveBeenCalledTimes(1);
      expect(vi.mocked(sendAdminBankTransferSettlementFigureAlert).mock.calls[0][0]).toMatchObject({
        owed: "underpaid",
        hasSupplementaryInvoice: true,
        owedCents: 15000,
        cashCents: 10000,
      });
    });
  });

  it("treats DELETED payment records as no cash evidence (#1435)", async () => {
    // amountPaid absent, and the only payment record was reversed: the
    // fallback must not read a DELETED payment as money.
    mockPendingInternetBankingInboundEvent({
      invoicePayments: [
        { paymentID: "xpay_deleted", amount: 123.45, status: "DELETED" },
      ],
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentTransactionCreate).not.toHaveBeenCalled();
    for (const [args] of mocks.paymentTransactionUpdateMany.mock.calls) {
      expect(args.data.status).toBeUndefined();
    }
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
    expect(sendBookingConfirmedEmail).not.toHaveBeenCalled();
  });

  it("settles an organiser group when its combined invoice is paid", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_settle_1",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_settle_1",
        correlationKey: "corr_settle_1",
        payload: { resourceId: "inv_settle_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_settle_1" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.groupSettlementFindFirst.mockResolvedValue({
      id: "settle_1",
      status: "PENDING",
    });
    mocks.applyGroupSettlementFromInvoice.mockResolvedValue({
      outcome: "settled",
      settledBookingIds: ["child_1", "child_2"],
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_settle_1",
              invoiceNumber: "INV-SETTLE-001",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              // #1435: group settlement is cash-gated too — the paid
              // fixture carries real cash evidence.
              amountPaid: 246.9,
              payments: [
                {
                  paymentID: "xpay_settle_1",
                  amount: 246.9,
                  invoiceNumber: "INV-SETTLE-001",
                  status: "AUTHORISED",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.groupSettlementFindFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          xeroInvoiceId: "inv_settle_1",
          source: "INTERNET_BANKING",
        }),
      })
    );
    // #3642: the invoice's cash rides along, compared under the settle lock.
    expect(mocks.applyGroupSettlementFromInvoice).toHaveBeenCalledWith(
      "inv_settle_1",
      CLUB_FORMAT_TEST,
      { collectedCents: 24690, receiptDate: "2026-07-02" },
    );
  });

  it("fails the inbound event when applying a paid group settlement throws, so it is retried (#1887)", async () => {
    // A transient apply failure (DB contention, lock timeout, capacity-lock
    // conflict) must not complete the event as PROCESSED: the settlement
    // would sit PENDING forever — never retried — while the organiser's
    // money is in the bank, and the group-settlement expiry path could later
    // cancel the whole group's child bookings despite payment. Same durable
    // deferral as #1435: the event FAILS into the inbound retry machinery,
    // which re-fetches the invoice fresh on every backoff sweep.
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_settle_retry",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_settle_retry",
        correlationKey: "corr_settle_retry",
        payload: { resourceId: "inv_settle_retry" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_settle_retry" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.groupSettlementFindFirst.mockResolvedValue({
      id: "settle_retry",
      status: "PENDING",
    });
    mocks.applyGroupSettlementFromInvoice.mockRejectedValue(
      new Error("lock timeout applying group settlement")
    );
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_settle_retry",
              invoiceNumber: "INV-SETTLE-RETRY",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              amountPaid: 246.9,
              payments: [
                {
                  paymentID: "xpay_settle_retry",
                  amount: 246.9,
                  invoiceNumber: "INV-SETTLE-RETRY",
                  status: "AUTHORISED",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 1,
      skipped: 0,
    });

    expect(mocks.applyGroupSettlementFromInvoice).toHaveBeenCalledWith(
      "inv_settle_retry",
      CLUB_FORMAT_TEST,
      { collectedCents: 24690, receiptDate: "2026-07-02" },
    );
    expect(mocks.inboundUpdate).toHaveBeenCalledWith({
      where: { id: "evt_settle_retry" },
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: expect.stringContaining("lock timeout"),
      }),
    });
    // Nothing was settled and no child booking flipped PAID on this pass.
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  it("keeps a mismatched group settlement terminal: alerts admins without failing the event (#1033)", async () => {
    // amount_mismatch is an expected business outcome (a child booking
    // changed while the combined invoice sat open), not a transient fault:
    // the event completes PROCESSED — no FAILED retry loop — and operators
    // are alerted to reconcile manually.
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_settle_mismatch",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_settle_mismatch",
        correlationKey: "corr_settle_mismatch",
        payload: { resourceId: "inv_settle_mismatch" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_settle_mismatch" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.groupSettlementFindFirst.mockResolvedValue({
      id: "settle_mismatch",
      status: "PENDING",
    });
    mocks.applyGroupSettlementFromInvoice.mockResolvedValue({
      outcome: "amount_mismatch",
      settledBookingIds: [],
    });
    mocks.groupSettlementFindUnique.mockResolvedValue({
      amountCents: 24690,
      groupBooking: {
        organiserMember: { firstName: "Olive", lastName: "Organiser" },
        organiserBooking: {
          checkIn: new Date("2026-08-01T00:00:00.000Z"),
          checkOut: new Date("2026-08-03T00:00:00.000Z"),
        },
      },
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_settle_mismatch",
              invoiceNumber: "INV-SETTLE-MISMATCH",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              amountPaid: 246.9,
              payments: [
                {
                  paymentID: "xpay_settle_mismatch",
                  amount: 246.9,
                  invoiceNumber: "INV-SETTLE-MISMATCH",
                  status: "AUTHORISED",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        memberName: "Olive Organiser",
        amountCents: 24690,
        errorMessage: expect.stringContaining("no longer matches"),
        paymentIntentId: "inv_settle_mismatch",
      }),
      CLUB_FORMAT_TEST,
    );
    // The settlement stays PENDING for manual reconciliation: no child
    // booking flipped PAID.
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  it("alerts operators when a paid group invoice is fenced by cancellation (#1881)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_settle_cancelled",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_settle_cancelled",
        correlationKey: "corr_settle_cancelled",
        payload: { resourceId: "inv_settle_cancelled" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_settle_cancelled" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.groupSettlementFindFirst.mockResolvedValue({
      id: "settle_cancelled",
      status: "FAILED",
    });
    mocks.applyGroupSettlementFromInvoice.mockResolvedValue({
      outcome: "cancelled",
      settledBookingIds: [],
    });
    mocks.groupSettlementFindUnique.mockResolvedValue({
      amountCents: 24690,
      groupBooking: {
        organiserMember: { firstName: "Olive", lastName: "Organiser" },
        organiserBooking: {
          checkIn: new Date("2026-08-01T00:00:00.000Z"),
          checkOut: new Date("2026-08-03T00:00:00.000Z"),
        },
      },
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_settle_cancelled",
              invoiceNumber: "INV-SETTLE-CANCELLED",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              amountPaid: 246.9,
              payments: [
                {
                  paymentID: "xpay_settle_cancelled",
                  amount: 246.9,
                  invoiceNumber: "INV-SETTLE-CANCELLED",
                  status: "AUTHORISED",
                },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(sendAdminPaymentFailureAlert).toHaveBeenCalledWith(
      expect.objectContaining({
        memberName: "Olive Organiser",
        amountCents: 24690,
        errorMessage: expect.stringContaining("paid after the organiser cancelled"),
        paymentIntentId: "inv_settle_cancelled",
      }),
      CLUB_FORMAT_TEST,
    );
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  it("does not settle a group when its combined invoice was cleared by credit allocation (#1435)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_settle_alloc",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_settle_alloc",
        correlationKey: "corr_settle_alloc",
        payload: { resourceId: "inv_settle_alloc" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_settle_alloc" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.groupSettlementFindFirst.mockResolvedValue({
      id: "settle_alloc",
      status: "PENDING",
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_settle_alloc",
              invoiceNumber: "INV-SETTLE-ALLOC",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              // Written off in Xero with a credit note: PAID, zero cash.
              amountPaid: 0,
              payments: [],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // Zero cash: the settlement stays PENDING (the group-settlement reaper
    // owns its expiry), and no child booking flips PAID.
    expect(mocks.applyGroupSettlementFromInvoice).not.toHaveBeenCalled();
    expect(mocks.bookingUpdate).not.toHaveBeenCalled();
  });

  it("does not settle a group when the matched settlement is already succeeded", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_settle_2",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_settle_2",
        correlationKey: "corr_settle_2",
        payload: { resourceId: "inv_settle_2" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_settle_2" });
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    mocks.groupSettlementFindFirst.mockResolvedValue({
      id: "settle_2",
      status: "SUCCEEDED",
    });
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_settle_2",
              invoiceNumber: "INV-SETTLE-002",
              date: "2026-07-01",
              status: "PAID",
              fullyPaidOnDate: "2026-07-02",
              contact: { contactID: "contact_1" },
              payments: [],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({
      succeeded: 1,
      failed: 0,
    });

    expect(mocks.applyGroupSettlementFromInvoice).not.toHaveBeenCalled();
  });

  it("recovers missing supplementary invoice and payment links from the outbound operation ledger", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_2b",
        source: "webhook",
        eventCategory: "INVOICE",
        eventType: "UPDATE",
        resourceId: "inv_sup_1",
        correlationKey: "corr_2b",
        payload: { resourceId: "inv_sup_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_2b" });
    mocks.linkFindMany.mockResolvedValueOnce([]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      {
        localModel: "BookingModification",
        localId: "mod_1",
      },
    ]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_sup_1",
              invoiceNumber: "INV-SUP-001",
              date: "2026-04-10",
              contact: { contactID: "contact_1" },
              payments: [
                {
                  paymentID: "xpay_sup_1",
                  amount: 30,
                  invoiceNumber: "INV-SUP-001",
                  status: "PAID",
                },
                // #5749: Xero gave no amount; the link records none, never zero.
                { paymentID: "xpay_sup_2", invoiceNumber: "INV-SUP-001", status: "AUTHORISED" },
              ],
              lineItems: [{ accountCode: "200" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "BookingModification",
        localId: "mod_1",
        xeroObjectType: "INVOICE",
        xeroObjectId: "inv_sup_1",
        role: "SUPPLEMENTARY_INVOICE",
      })
    );
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "BookingModification",
        localId: "mod_1",
        xeroObjectType: "PAYMENT",
        xeroObjectId: "xpay_sup_1",
        role: "SUPPLEMENTARY_INVOICE_PAYMENT",
        // #5749: Xero's 30.00 in integer cents, never as dollars; the rest of what Xero said is kept.
        metadata: { invoiceId: "inv_sup_1", amountCents: 3_000, date: null, paymentType: null, status: "PAID" },
      })
    );
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        xeroObjectId: "xpay_sup_2",
        role: "SUPPLEMENTARY_INVOICE_PAYMENT",
        metadata: { invoiceId: "inv_sup_1", amountCents: null, date: null, paymentType: null, status: "AUTHORISED" },
      })
    );
  });

  it("reconciles payment events into restored payment links and subscription refresh", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_3",
        source: "webhook",
        eventCategory: "PAYMENT",
        eventType: "CREATE",
        resourceId: "xpay_1",
        correlationKey: "corr_3",
        payload: { resourceId: "xpay_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_3" });
    mocks.linkFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
        {
          localModel: "MemberSubscription",
          localId: "sub_1",
          xeroObjectType: "SUBSCRIPTION",
          role: "SUBSCRIPTION_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany.mockResolvedValue([
      {
        id: "pay_1",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
      },
    ]);
    mocks.subscriptionFindMany.mockResolvedValue([
      {
        id: "sub_1",
        memberId: "mem_1",
        seasonYear: 2026,
      },
    ]);
    mocks.checkMembershipStatus.mockResolvedValue({
      status: "PAID",
      xeroInvoiceId: "inv_1",
    });
    const accountingApi = {
      getPayment: vi.fn().mockResolvedValue({
        body: {
          payments: [
            {
              paymentID: "xpay_1",
              amount: 123.45,
              invoiceNumber: "INV-001",
              invoice: {
                invoiceID: "inv_1",
                invoiceNumber: "INV-001",
              },
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    const result = await processStoredXeroInboundEvents();
    expect(result).toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: {
        xeroInvoiceId: "inv_1",
        xeroInvoiceNumber: "INV-001",
      },
    });
    expect(mocks.checkMembershipStatus).toHaveBeenCalledWith("mem_1", 2026, { yearEndMonth: 3 });
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "Payment",
        localId: "pay_1",
        xeroObjectType: "PAYMENT",
        xeroObjectId: "xpay_1",
        role: "INVOICE_PAYMENT",
        // #5749: Xero's 123.45 in integer cents, never as dollars; the rest of what Xero said is kept.
        metadata: { invoiceId: "inv_1", creditNoteId: null, amountCents: 12_345, date: null, paymentType: null, status: null },
      })
    );
  });

  it("writes the link of a payment Xero reports DELETED inactive, so it is never re-adopted (#4531)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_4531",
        source: "webhook",
        eventCategory: "PAYMENT",
        eventType: "UPDATE",
        resourceId: "xpay_deleted",
        correlationKey: "corr_4531",
        payload: { resourceId: "xpay_deleted" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_4531" });
    mocks.linkFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { localModel: "Payment", localId: "pay_1", xeroObjectType: "INVOICE", role: "PRIMARY_INVOICE" },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany.mockResolvedValue([]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    const accountingApi = {
      getPayment: vi.fn().mockResolvedValue({
        body: {
          payments: [
            { paymentID: "xpay_deleted", amount: 120, status: "DELETED", invoice: { invoiceID: "inv_1" } },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({ xero: { accountingApi }, tenantId: "tenant_1" });

    const result = await processStoredXeroInboundEvents();

    expect(result).toMatchObject({ succeeded: 1, failed: 0 });
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "Payment",
        localId: "pay_1",
        xeroObjectType: "PAYMENT",
        xeroObjectId: "xpay_deleted",
        role: "INVOICE_PAYMENT",
        active: false,
        metadata: expect.objectContaining({ status: "DELETED" }),
      })
    );
  });

  it("reconciles credit note events into canonical links, allocations, and refund payments", async () => {
    // ALP-917: the adoption re-reads the payment's pointer under its row, and finds it still empty.
    mocks.paymentFindUnique.mockImplementation(async (args: { select?: Record<string, boolean> }) =>
      args?.select?.xeroRefundCreditNoteId && Object.keys(args.select).length === 1 ? { xeroRefundCreditNoteId: null } : null);
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_4",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_1",
        correlationKey: "corr_4",
        payload: { resourceId: "cn_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_4" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_1",
          xeroObjectType: "CREDIT_NOTE",
          role: "REFUND_CREDIT_NOTE",
        },
      ])
      .mockResolvedValueOnce([
        {
          localId: "pay_1",
          xeroObjectId: "cn_1",
          metadata: {
            total: 50,
            status: "AUTHORISED",
          },
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_1",
          xeroRefundCreditNoteId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_1",
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
      ]);
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_1",
              creditNoteNumber: "CN-001",
              total: 50,
              appliedAmount: 50,
              remainingCredit: 0,
              allocations: [
                {
                  amount: 50,
                  invoice: { invoiceID: "inv_1" },
                },
              ],
              payments: [
                {
                  paymentID: "refund_payment_1",
                  amount: 50,
                  creditNoteNumber: "CN-001",
                },
              ],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: {
        xeroRefundCreditNoteId: "cn_1",
      },
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: {
        refundedAmountCents: 5000,
        status: "PARTIALLY_REFUNDED",
      },
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          matchedAccountCreditPayments: 0,
          matchedRefundedPayments: 1,
          allocationsUpdated: 1,
          refundPaymentsUpdated: 1,
          relatedLinksUpdated: 1,
          updatedRefundedPayments: 1,
          updatedCredits: 0,
        }),
      })
    );
  });

  it("writes a refund payment the credit note reports DELETED inactive (#4531)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_4531_cn",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_1",
        correlationKey: "corr_4531_cn",
        payload: { resourceId: "cn_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_4531_cn" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_1",
          xeroObjectType: "CREDIT_NOTE",
          role: "REFUND_CREDIT_NOTE",
        },
      ])
      .mockResolvedValueOnce([
        {
          localId: "pay_1",
          xeroObjectId: "cn_1",
          metadata: {
            total: 50,
            status: "AUTHORISED",
          },
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_1",
          xeroRefundCreditNoteId: null,
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_1",
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
      ]);
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_1",
              creditNoteNumber: "CN-001",
              total: 50,
              appliedAmount: 50,
              remainingCredit: 0,
              allocations: [
                {
                  amount: 50,
                  invoice: { invoiceID: "inv_1" },
                },
              ],
              payments: [
                {
                  paymentID: "refund_payment_1",
                  amount: 50,
                  creditNoteNumber: "CN-001",
                },
                { paymentID: "refund_payment_deleted", amount: 50, status: "DELETED" },
              ],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({ xeroObjectId: "refund_payment_deleted", role: "REFUND_PAYMENT", active: false }),
    );
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({ xeroObjectId: "refund_payment_1", role: "REFUND_PAYMENT", active: true }),
    );

    // #5749: the credit-note sync stores Xero's 50.00 in integer cents, never as dollars, the shape the
    // inbound payment sync stores on the same link, so the link no longer changes shape with whichever ran last.
    const refundLink = mocks.upsertXeroObjectLink.mock.calls
      .map(([link]) => link)
      .find((link) => link.xeroObjectId === "refund_payment_1" && link.role === "REFUND_PAYMENT");
    expect(refundLink.metadata).toEqual({ invoiceId: null, creditNoteId: "cn_1", amountCents: 5_000, date: null, paymentType: null, status: null });
    // What reads a refund payment link still reads it: the amount, and the credit note the payment sits on.
    expect(readPaymentLinkAmountCents(refundLink.metadata)).toBe(5_000);
    expect(documentNamedByLink(refundLink)).toEqual({ kind: "CREDIT_NOTE", id: "cn_1" });
    expect(refundNoteSettlementOnRecord("cn_1", { paymentLinks: [refundLink], noteOperations: [] })).toBe(true);
  });

  it("reconciles a CREDITNOTE webhook, including a VOIDED note, and ignores a redelivery", async () => {
    // Xero's webhook category is CREDITNOTE (no underscore). The recorded
    // status comes from the credit-note read, the same path a CREDIT_NOTE row
    // already used. A second delivery of the same correlation key is a no-op.
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_cn_void",
        source: "webhook",
        eventCategory: "CREDITNOTE",
        eventType: "UPDATE",
        resourceId: "cn_void_1",
        correlationKey: "corr_cn_void",
        payload: {
          eventCategory: "CREDITNOTE",
          eventType: "UPDATE",
          resourceId: "cn_void_1",
          data: { Type: "ACCRECCREDIT", Status: "VOIDED" },
        },
      },
    ]);
    mocks.processedCreate
      .mockResolvedValueOnce({ id: "processed_cn_void" })
      .mockRejectedValueOnce(Object.assign(new Error("unique"), { code: "P2002" }));
    mocks.linkFindMany.mockResolvedValue([
      {
        localModel: "Payment",
        localId: "pay_void_1",
        xeroObjectType: "CREDIT_NOTE",
        role: "REFUND_CREDIT_NOTE",
      },
    ]);
    mocks.paymentFindMany.mockResolvedValue([
      {
        id: "pay_void_1",
        xeroRefundCreditNoteId: "cn_void_1",
        amountCents: 5000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
      },
    ]);
    // #4288: the payment holds the note's refund-note row, so the recount decides under its Payment row lock.
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        $executeRaw: vi.fn(async () => 1),
        xeroObjectLink: { findMany: mocks.linkFindMany },
        payment: { findFirst: vi.fn(async () => ({ id: "pay_void_1" })), updateMany: mocks.paymentUpdateMany },
      }),
    );
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_void_1",
              creditNoteNumber: "CN-VOID-1",
              status: "VOIDED",
              total: 50,
              appliedAmount: 0,
              remainingCredit: 0,
              allocations: [],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(accountingApi.getCreditNote).toHaveBeenCalledTimes(1);
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "Payment",
        localId: "pay_void_1",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn_void_1",
        role: "REFUND_CREDIT_NOTE",
        metadata: expect.objectContaining({ status: "VOIDED" }),
        mergeMetadata: true,
      }),
    );
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          handled: true,
          kind: "CREDIT_NOTE",
          resourceId: "cn_void_1",
        }),
      }),
    );

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 0,
      skipped: 1,
    });
    expect(accountingApi.getCreditNote).toHaveBeenCalledTimes(1);
  });

  it("fails a credit-note event whose refunded-total claim was lost twice, so it is retried rather than left unwritten (#4095 item 6)", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_cn_lost",
        source: "webhook",
        eventCategory: "CREDITNOTE",
        eventType: "UPDATE",
        resourceId: "cn_lost_1",
        correlationKey: "corr_cn_lost",
        payload: { eventCategory: "CREDITNOTE", eventType: "UPDATE", resourceId: "cn_lost_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValueOnce({ id: "processed_cn_lost" });
    mocks.linkFindMany.mockResolvedValue([
      { localModel: "Payment", localId: "pay_lost_1", xeroObjectType: "CREDIT_NOTE", xeroObjectId: "cn_lost_1", role: "REFUND_CREDIT_NOTE", active: true, metadata: { status: "AUTHORISED", total: 50 } },
    ]);
    mocks.paymentFindMany.mockResolvedValue([
      { id: "pay_lost_1", xeroRefundCreditNoteId: "cn_lost_1", amountCents: 5000, refundedAmountCents: 0, status: "SUCCEEDED" },
    ]);
    // A concurrent writer moves the row before each claim: both passes lose it.
    mocks.paymentUpdateMany.mockResolvedValue({ count: 0 });
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        $executeRaw: vi.fn(async () => 1),
        xeroObjectLink: { findMany: mocks.linkFindMany },
        payment: { findFirst: vi.fn(async () => ({ id: "pay_lost_1" })), updateMany: mocks.paymentUpdateMany },
      }),
    );
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getCreditNote: vi.fn().mockResolvedValue({
            body: {
              creditNotes: [
                { creditNoteID: "cn_lost_1", creditNoteNumber: "CN-LOST-1", status: "AUTHORISED", total: 50, appliedAmount: 0, remainingCredit: 0, allocations: [], payments: [] },
              ],
            },
          }),
        },
      },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 0,
      failed: 1,
      skipped: 0,
    });
    expect(mocks.inboundUpdate).toHaveBeenCalledWith({
      where: { id: "evt_cn_lost" },
      data: expect.objectContaining({
        status: "FAILED",
        errorMessage: expect.stringContaining("payment(s) pay_lost_1 lost its claim twice"),
      }),
    });
    // The links were written first; the retry recounts.
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({ localId: "pay_lost_1", xeroObjectId: "cn_lost_1", role: "REFUND_CREDIT_NOTE" }),
    );
  });

  it("logs a webhook category that has no reconciler instead of treating it as handled work", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_prepay",
        source: "webhook",
        eventCategory: "PREPAYMENT",
        eventType: "UPDATE",
        resourceId: "prepay_1",
        correlationKey: "corr_prepay",
        payload: { resourceId: "prepay_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_prepay" });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.getAuthenticatedXeroClient).not.toHaveBeenCalled();
    expect(vi.mocked(logger.warn)).toHaveBeenCalledWith(
      expect.objectContaining({
        inboundEventId: "evt_prepay",
        eventCategory: "PREPAYMENT",
        eventType: "UPDATE",
        resourceId: "prepay_1",
      }),
      "No inbound reconciliation handler for Xero webhook category",
    );
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          handled: false,
          kind: "PREPAYMENT",
        }),
      }),
    );
  });

  it("MUTATION (#3880 F1): inbound reconcile of a per-refund note never makes it the payment's canonical note", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_3880",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_review",
        correlationKey: "corr_3880",
        payload: { resourceId: "cn_review" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_3880" });
    // A bank payment holding only a review's per-refund note: its field is empty by design.
    mocks.linkFindMany.mockImplementation((async ({ where }: any) => {
      if (where?.xeroObjectId === "cn_review" && where?.active === true) {
        return [{ localModel: "Payment", localId: "pay_1", xeroObjectType: "CREDIT_NOTE", role: "REFUND_CREDIT_NOTE" }];
      }
      return [];
    }) as never);
    mocks.txLinkFindMany.mockImplementation(async ({ where }) => where?.localId === "pay_1" && where?.role === "REFUND_CREDIT_NOTE"
      ? [{ localId: "pay_1", xeroObjectId: "cn_review", metadata: { amountCents: 3000, perDelta: true } }]
      : []);
    mocks.paymentFindMany.mockImplementation((async ({ where }: any) =>
      where?.OR ? [{ id: "pay_1", xeroRefundCreditNoteId: null }] : []) as never);
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getCreditNote: vi.fn().mockResolvedValue({
            body: { creditNotes: [{ creditNoteID: "cn_review", creditNoteNumber: "CN-R", status: "PAID", total: 30, remainingCredit: 0, payments: [] }] },
          }),
        },
      },
      tenantId: "tenant_1",
    });

    await processStoredXeroInboundEvents();

    expect(mocks.paymentUpdate).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ xeroRefundCreditNoteId: "cn_review" }) }),
    );
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalled();
  });

  /**
   * #4705: an in-memory `MemberCredit` table behind the stamp's two reads and
   * its single-row write, so the inbound reconcile's stamp is observed on rows.
   */
  function memberCreditTable(
    rows: Array<{ id: string; createdAt: string; xeroCreditNoteId?: string | null; type?: string; description?: string; sourceBookingId?: string }>
  ) {
    const table = rows.map((row) => ({
      memberId: "mem_credit_1",
      sourceBookingId: "bk123456789",
      type: "CANCELLATION_REFUND",
      amountCents: 9700,
      description: "Cancellation refund for booking bk123456",
      ...row,
      xeroCreditNoteId: row.xeroCreditNoteId ?? null,
    }));
    const matches = (row: (typeof table)[number], where: Record<string, unknown>) =>
      Object.entries(where).every(([key, value]) => {
        const field = (row as Record<string, unknown>)[key];
        if (value && typeof value === "object" && "in" in value) return (value as { in: unknown[] }).in.includes(field);
        return field === value;
      });
    mocks.memberCreditFindFirst.mockImplementation((async ({ where }: { where: Record<string, unknown> }) => {
      const found = table.filter((row) => matches(row, where)).sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))[0];
      return found ? { id: found.id } : null;
    }) as never);
    mocks.memberCreditUpdateMany.mockImplementation((async ({ where, data }: { where: Record<string, unknown>; data: { xeroCreditNoteId: string } }) => {
      const hit = table.filter((row) => matches(row, where));
      for (const row of hit) row.xeroCreditNoteId = data.xeroCreditNoteId;
      return { count: hit.length };
    }) as never);
    return () => Object.fromEntries(table.map((row) => [row.id, row.xeroCreditNoteId]));
  }

  /**
   * An account-credit note event for `cn_credit_1`, linked to each payment of
   * booking `bk123456789`. Each payment's own outbox row raised the note as an
   * account-credit note naming no credit, as a row queued before #4685 does;
   * a test overrides `xeroSyncOperationFindMany` for any other row.
   */
  function mockAccountCreditNoteEvent(paymentIds: string[] = ["pay_credit_1"], bookingOf: Record<string, string> = {}) {
    mocks.xeroSyncOperationFindMany.mockImplementation((async ({ where }: { where: { xeroObjectId?: string; localId?: { in?: string[] } } }) =>
      where?.xeroObjectId === "cn_credit_1"
        ? (where.localId?.in ?? []).map((localId) => ({ localId, requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 9700 } }))
        : []) as never);
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_5",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_credit_1",
        correlationKey: "corr_5",
        payload: { resourceId: "cn_credit_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_5" });
    mocks.linkFindMany
      .mockResolvedValueOnce(
        paymentIds.map((localId) => ({
          localModel: "Payment",
          localId,
          xeroObjectType: "CREDIT_NOTE",
          role: "ACCOUNT_CREDIT_NOTE",
        }))
      )
      .mockResolvedValueOnce(
        paymentIds.map((localId) => ({
          localId,
          xeroObjectId: "cn_credit_1",
          metadata: {
            total: 97,
            status: "AUTHORISED",
          },
        }))
      )
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce(
        paymentIds.map((id) => ({
          id,
          bookingId: bookingOf[id] ?? "bk123456789",
          booking: {
            memberId: "mem_credit_1",
          },
        }))
      )
      .mockResolvedValueOnce(
        paymentIds.map((id) => ({
          id,
          amountCents: 12000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        }))
      );
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_credit_1",
              creditNoteNumber: "CN-AC-001",
              total: 97,
              appliedAmount: 25,
              remainingCredit: 72,
              allocations: [],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });
  }

  it("reconciles account-credit note events into member credit Xero links", async () => {
    mockAccountCreditNoteEvent();
    const notes = memberCreditTable([{ id: "credit_1", createdAt: "2026-06-01" }]);

    const result = await processStoredXeroInboundEvents();
    expect(result).toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // #4705: through the outbox's stamp - the one candidate, by its id, under the null guard.
    expect(mocks.memberCreditFindFirst).toHaveBeenCalledWith({
      where: {
        memberId: "mem_credit_1",
        sourceBookingId: "bk123456789",
        type: "CANCELLATION_REFUND",
        amountCents: 9700,
        description: { in: expect.arrayContaining(["Cancellation refund for booking bk123456"]) },
        xeroCreditNoteId: null,
      },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      select: { id: true },
    });
    expect(mocks.memberCreditUpdateMany).toHaveBeenCalledWith({
      where: { id: "credit_1", xeroCreditNoteId: null },
      data: {
        xeroCreditNoteId: "cn_credit_1",
      },
    });
    expect(notes()).toEqual({ credit_1: "cn_credit_1" });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_credit_1" },
      data: {
        refundedAmountCents: 9700,
        status: "PARTIALLY_REFUNDED",
      },
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          matchedAccountCreditPayments: 1,
          matchedRefundedPayments: 1,
          updatedRefundedPayments: 1,
          updatedCredits: 1,
          refundPaymentsUpdated: 0,
        }),
      })
    );
  });

  // #4220: the evidence question is the one findFirst shaped `{ xeroCreditNoteId, amountCents: { gt: 0 } }`.
  function answerFundingLot(answer: () => Promise<{ id: string } | null>) {
    const table = mocks.memberCreditFindFirst.getMockImplementation()!;
    mocks.memberCreditFindFirst.mockImplementation((async (args: { where: { amountCents?: { gt?: number } } }) =>
      args.where.amountCents?.gt === 0 ? answer() : table(args as never)) as never);
  }
  const accountCreditLinkWrites = () =>
    mocks.upsertXeroObjectLink.mock.calls
      .map(([link]) => link as { role: string; xeroObjectType: string; metadata: Record<string, unknown> })
      .filter((link) => link.xeroObjectType === "CREDIT_NOTE" && link.role === "ACCOUNT_CREDIT_NOTE");

  it("#4220: keeps the note's spend reading with its link when the note funds a lot, beside the status snapshot", async () => {
    mockAccountCreditNoteEvent();
    memberCreditTable([{ id: "credit_1", createdAt: "2026-06-01", xeroCreditNoteId: "cn_credit_1" }]);
    answerFundingLot(async () => ({ id: "credit_1" }));

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    // The link's first write carries the reading; every later write of it merges, so none removes it.
    const [first, ...later] = accountCreditLinkWrites();
    expect(first).toMatchObject({ mergeMetadata: true, metadata: { remainingCredit: 72 } });
    expect(first!.metadata.spendEvidence).toEqual({
      status: null,
      totalCents: 9700,
      remainingCents: 7200,
      allocations: [],
      payments: [],
      noteUpdatedAt: null,
      observedAt: expect.any(String),
    });
    for (const link of later) expect(link).toMatchObject({ mergeMetadata: true });
  });

  it("#4220: keeps no reading for a note that funds no lot, and a failed read never fails the event", async () => {
    for (const answer of [async () => null, async () => Promise.reject(new Error("db blip"))]) {
      vi.clearAllMocks();
      mockAccountCreditNoteEvent();
      memberCreditTable([{ id: "credit_1", createdAt: "2026-06-01", xeroCreditNoteId: "cn_credit_1" }]);
      answerFundingLot(answer);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      const writes = accountCreditLinkWrites();
      expect(writes.length).toBeGreaterThan(0);
      for (const link of writes) expect(link.metadata).not.toHaveProperty("spendEvidence");
    }
  });

  it("MUTATION #4705: an inbound account-credit note on a booking with two equal credits stamps one only, the oldest", async () => {
    mockAccountCreditNoteEvent();
    // Two credits agreeing on member, booking, amount and description: the old
    // `updateMany` stamped both with this one note.
    const notes = memberCreditTable([
      { id: "credit_newer", createdAt: "2026-06-02" },
      { id: "credit_older", createdAt: "2026-06-01" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(notes()).toEqual({ credit_newer: null, credit_older: "cn_credit_1" });
    for (const [args] of mocks.memberCreditUpdateMany.mock.calls) {
      expect((args as { where: { id?: string } }).where.id).toEqual(expect.any(String));
    }
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({ responsePayload: expect.objectContaining({ updatedCredits: 1 }) })
    );
  });

  it("MUTATION #4705: the credit the note's own outbox row named is stamped, not the older equal one", async () => {
    mockAccountCreditNoteEvent();
    const notes = memberCreditTable([
      { id: "credit_older", createdAt: "2026-06-01" },
      { id: "credit_newer", createdAt: "2026-06-02" },
    ]);
    mocks.xeroSyncOperationFindMany.mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
      where?.xeroObjectId === "cn_credit_1" && where?.localModel === "Payment"
        ? [{ localId: "pay_credit_1", requestPayload: { creditNotes: [], refundAmountCents: 9700, queueType: "ACCOUNT_CREDIT_NOTE", memberCreditId: "credit_newer" } }]
        : []) as never);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.xeroSyncOperationFindMany).toHaveBeenCalledWith({
      where: {
        direction: "OUTBOUND",
        entityType: "CREDIT_NOTE",
        operationType: "CREATE",
        localModel: "Payment",
        localId: { in: ["pay_credit_1"] },
        xeroObjectId: "cn_credit_1",
      },
      select: { localId: true, requestPayload: true },
    });
    expect(notes()).toEqual({ credit_older: null, credit_newer: "cn_credit_1" });
  });

  it("#4705: outbox rows naming different credits tie the note to none, so the stamp falls back to one credit", async () => {
    mockAccountCreditNoteEvent();
    const notes = memberCreditTable([
      { id: "credit_older", createdAt: "2026-06-01" },
      { id: "credit_newer", createdAt: "2026-06-02" },
    ]);
    mocks.xeroSyncOperationFindMany.mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
      where?.xeroObjectId === "cn_credit_1"
        ? [
            { localId: "pay_credit_1", requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 9700, memberCreditId: "credit_newer" } },
            { localId: "pay_credit_1", requestPayload: { creditNotes: [], refundAmountCents: 9700, memberCreditId: "credit_older" } },
            { localId: "pay_credit_1", requestPayload: null },
          ]
        : []) as never);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(notes()).toEqual({ credit_older: "cn_credit_1", credit_newer: null });
  });

  it("MUTATION #4705: an Internet Banking late-cash credit takes an inbound note no outbox row ties to a credit, through the fallback", async () => {
    mockAccountCreditNoteEvent();
    // The fallback reads the pipeline's three descriptions; the handler's old
    // stamp read the cancellation flow's alone and left this credit unstamped.
    const notes = memberCreditTable([
      { id: "credit_ib", createdAt: "2026-06-01", description: internetBankingLateCashCreditDescription("bk123456789", { bookingCancelled: true }) },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(notes()).toEqual({ credit_ib: "cn_credit_1" });
  });

  it("MUTATION #4705 (PR #4711 review): a note a lot of another kind, or an applied slice, already records stamps no cancellation credit", async () => {
    mockAccountCreditNoteEvent();
    const notes = memberCreditTable([
      { id: "lot_admin", createdAt: "2026-05-01", type: "ADMIN_ADJUSTMENT", description: "Admin adjustment", xeroCreditNoteId: "cn_credit_1" },
      { id: "credit_cancel", createdAt: "2026-06-01" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });
    expect(notes()).toEqual({ lot_admin: "cn_credit_1", credit_cancel: null });

    vi.clearAllMocks();
    mockAccountCreditNoteEvent();
    const slicedNotes = memberCreditTable([{ id: "credit_cancel", createdAt: "2026-06-01" }]);
    mocks.memberCreditNoteAllocationFindFirst.mockImplementation((async ({ where }: { where: { xeroCreditNoteId?: string } }) =>
      where.xeroCreditNoteId === "cn_credit_1" ? { id: "slice_1" } : null) as never);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });
    expect(slicedNotes()).toEqual({ credit_cancel: null });
    expect(mocks.memberCreditUpdateMany).not.toHaveBeenCalled();
  });

  it("MUTATION #4705 (PR #4711 review): a credit the outbox row named is stamped only through the payment that named it, with no warning from another booking's payment", async () => {
    // pay_other, on another booking, is read first; the row names pay_credit_1's credit.
    mockAccountCreditNoteEvent(["pay_other", "pay_credit_1"], { pay_other: "bk_other_booking" });
    const notes = memberCreditTable([
      { id: "credit_older", createdAt: "2026-06-01" },
      { id: "credit_newer", createdAt: "2026-06-02" },
    ]);
    mocks.xeroSyncOperationFindMany.mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
      where?.xeroObjectId === "cn_credit_1" && where?.localModel === "Payment"
        ? [{ localId: "pay_credit_1", requestPayload: { queueType: "ACCOUNT_CREDIT_NOTE", refundAmountCents: 9700, memberCreditId: "credit_newer" } }]
        : []) as never);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(notes()).toEqual({ credit_older: null, credit_newer: "cn_credit_1" });
    expect(mocks.memberCreditUpdateMany).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining("not stamped on its credit"));
  });

  it("MUTATION #4705 (PR #4711 review): a note linked to payments on two bookings stamps one credit, not one per booking", async () => {
    mockAccountCreditNoteEvent(["pay_credit_1", "pay_other"], { pay_other: "bk_other_booking" });
    // The stamp's own holder check is per booking, so the pass ends at its first stamp.
    const notes = memberCreditTable([
      { id: "credit_here", createdAt: "2026-06-01" },
      { id: "credit_there", createdAt: "2026-06-01", sourceBookingId: "bk_other_booking", description: "Cancellation refund for booking bk_other" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(notes()).toEqual({ credit_here: "cn_credit_1", credit_there: null });
  });

  it.each([
    ["an applied-credit remainder mint's row (creditNotes alone)", [{ localId: "pay_credit_1", requestPayload: { creditNotes: [{ lineItems: [{ unitAmount: 97 }] }] } }]],
    ["a refund note's row", [{ localId: "pay_credit_1", requestPayload: { creditNotes: [], allocation: { invoiceId: "inv_1", amount: 97 }, refundAmountCents: 9700 } }]],
    ["no row at all (a note made by hand in Xero)", []],
  ])(
    "MUTATION #4705 (PR #4711 review): a replay through a stale ACCOUNT_CREDIT_NOTE link whose payment has %s stamps nothing",
    async (_label, rows) => {
      // Local provenance linked the payment once (#4712); the slice is gone, no
      // lot records the note, and the booking holds an equal cancellation credit.
      mockAccountCreditNoteEvent();
      const notes = memberCreditTable([{ id: "credit_cancel", createdAt: "2026-06-01" }]);
      mocks.xeroSyncOperationFindMany.mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
        where?.xeroObjectId === "cn_credit_1" ? rows : []) as never);

      await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

      expect(notes()).toEqual({ credit_cancel: null });
      expect(mocks.memberCreditUpdateMany).not.toHaveBeenCalled();
      // The rest of the reconcile still runs for the payment.
      expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
        expect.objectContaining({ id: "op_1" }),
        expect.objectContaining({ responsePayload: expect.objectContaining({ matchedAccountCreditPayments: 1, updatedCredits: 0 }) })
      );
    }
  );

  it("MUTATION #4705: two account-credit payments on the booking stamp the note on one credit, and a credit already holding it stops the stamp", async () => {
    mockAccountCreditNoteEvent(["pay_credit_1", "pay_credit_2"]);
    const notes = memberCreditTable([
      { id: "credit_older", createdAt: "2026-06-01" },
      { id: "credit_newer", createdAt: "2026-06-02" },
    ]);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    // One stamp for the note across both payments' passes.
    expect(notes()).toEqual({ credit_older: "cn_credit_1", credit_newer: null });
    expect(mocks.memberCreditUpdateMany).toHaveBeenCalledTimes(1);
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({ responsePayload: expect.objectContaining({ matchedAccountCreditPayments: 2, updatedCredits: 1 }) })
    );
  });

  /** #1925's admin-adjustment remainder note `cn_admin_1`, applied to booking `bk_admin_1`, its final allocation deleted in Xero. */
  async function mockAdminRemainderNoteEvent() {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_1925",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_admin_1",
        correlationKey: "corr_1925",
        payload: { resourceId: "cn_admin_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_1925" });

    // No CANCELLATION_REFUND rows exist for this note; the fallback (#1925)
    // resolves the applied-credit context from the precise slice + active link.
    mocks.memberCreditNoteAllocationFindMany.mockResolvedValue([
      {
        id: "slice_admin_1",
        appliedToBookingId: "bk_admin_1",
        memberCredit: { memberId: "mem_admin_1" },
      },
    ]);

    mocks.linkFindMany.mockImplementation(async (args?: { where?: Record<string, unknown> }) => {
      const where = (args?.where ?? {}) as {
        xeroObjectType?: string;
        role?: { in?: string[] } | string;
      };
      if (where.xeroObjectType === "CREDIT_NOTE") {
        // No pre-existing ACCOUNT_CREDIT_NOTE link: the gate must open via the
        // #1925 local-provenance fallback, not an inherited link.
        return [];
      }
      if (
        where.xeroObjectType === "ALLOCATION" &&
        typeof where.role === "object" &&
        where.role?.in?.includes("APPLIED_CREDIT_ALLOCATION")
      ) {
        // Active allocation link proving Xero previously carried the allocation
        // (used by both the fallback resolver and the deleted-target diff).
        return [
          {
            localModel: "MemberCreditNoteAllocation",
            localId: "slice_admin_1",
            metadata: {
              creditNoteId: "cn_admin_1",
              invoiceId: "inv_admin_1",
              amountCents: 3000,
            },
          },
        ];
      }
      return [];
    });

    mocks.memberCreditFindMany.mockImplementation(async (args?: { where?: { type?: string } }) => {
      const type = args?.where?.type;
      if (type === "CANCELLATION_REFUND") {
        return []; // force the #1925 fallback
      }
      if (type === "BOOKING_APPLIED") {
        return [
          {
            id: "hist_admin_1",
            amountCents: -3000,
            description: "Applied to booking bk_admin_",
            xeroCreditNoteId: "cn_admin_1",
          },
        ];
      }
      return [];
    });

    mocks.paymentFindMany.mockImplementation(
      async (args?: { where?: Record<string, unknown>; select?: Record<string, unknown> }) => {
        const where = (args?.where ?? {}) as {
          id?: { in?: string[] };
          booking?: { memberId?: string };
          OR?: Array<Record<string, unknown>>;
        };
        if (where.id?.in) {
          if (args?.select?.refundedAmountCents) {
            return [
              {
                id: "pay_admin_1",
                amountCents: 12000,
                refundedAmountCents: 0,
                status: "SUCCEEDED",
                source: "INTERNET_BANKING",
              },
            ];
          }
          return [
            {
              id: "pay_admin_1",
              bookingId: "bk_admin_1",
              booking: { memberId: "mem_admin_1" },
            },
          ];
        }
        if (where.booking?.memberId) {
          return [{ id: "pay_admin_1", bookingId: "bk_admin_1" }];
        }
        if (where.OR) {
          const isDirectRefundLookup = where.OR.some(
            (clause) => "xeroRefundCreditNoteId" in clause,
          );
          if (isDirectRefundLookup) {
            return [];
          }
          return [
            {
              id: "pay_admin_1",
              bookingId: "bk_admin_1",
              amountCents: 12000,
              creditAppliedCents: 3000,
              booking: { memberId: "mem_admin_1" },
            },
          ];
        }
        return [];
      },
    );

    mocks.memberCreditUpdateMany.mockResolvedValue({ count: 0 });
    mocks.memberCreditNoteAllocationAggregate.mockResolvedValue({
      _sum: { amountCents: 0 },
    });
    mocks.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } }) // unstamped
      .mockResolvedValueOnce({ _sum: { amountCents: -3000 } }) // current ledger
      .mockResolvedValue({ _sum: { amountCents: 0 } }); // post-offset total
    mocks.paymentFindUnique.mockResolvedValue({ creditAppliedCents: 3000 });
    mocks.repairLegacyAppliedCreditNoteAllocationsForBooking.mockResolvedValue(0);

    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_admin_1",
              creditNoteNumber: "CN-ADMIN-001",
              total: 30,
              appliedAmount: 0,
              remainingCredit: 30,
              allocations: [], // final allocation deleted at the provider
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });
  }

  it("MUTATION #4705 (PR #4711 review): a note resolved only through local provenance stamps no cancellation credit on the booking it was applied to", async () => {
    await mockAdminRemainderNoteEvent();
    // Booking bk_admin_1 also holds an unstamped cancellation credit of the
    // note's amount; the note was raised for no credit there.
    mocks.memberCreditFindFirst.mockImplementation((async ({ where }: { where: Record<string, unknown> }) =>
      where.type === "CANCELLATION_REFUND" && where.xeroCreditNoteId === null ? { id: "credit_bk_admin_cancel" } : null) as never);
    // The slice local provenance resolved through records the note, as the real row does.
    mocks.memberCreditNoteAllocationFindFirst.mockImplementation((async ({ where }: { where: { xeroCreditNoteId?: string } }) =>
      where.xeroCreditNoteId === "cn_admin_1" ? { id: "slice_admin_1" } : null) as never);
    // That credit would take a stamp, as the real row would.
    mocks.memberCreditUpdateMany.mockImplementation((async ({ where }: { where: { id?: string } }) => ({ count: where.id === "credit_bk_admin_cancel" ? 1 : 0 })) as never);

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    expect(mocks.memberCreditUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ id: "credit_bk_admin_cancel" }) }));
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      // The rest of the reconcile still runs against the resolved payment.
      expect.objectContaining({ responsePayload: expect.objectContaining({ matchedAppliedCreditPayments: 1, matchedAllocatedPayments: 1, updatedCredits: 0 }) })
    );
  });

  it("repairs an admin-adjustment-minted note (no CANCELLATION_REFUND provenance) whose final allocation was deleted in Xero (#1925)", async () => {
    await mockAdminRemainderNoteEvent();

    const result = await processStoredXeroInboundEvents();
    expect(result).toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // The deleted final allocation is reconciled to zero: a single +3000 offset
    // is appended (append-only) to net the historical -3000 application.
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amountCents: 3000,
        type: "BOOKING_APPLIED",
        appliedToBookingId: "bk_admin_1",
        xeroCreditNoteId: "cn_admin_1",
      }),
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_admin_1" },
      data: { creditAppliedCents: 0 },
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          // The fallback opened the applied-credit repair gate for a note with
          // no CANCELLATION_REFUND provenance, and the deleted-final-allocation
          // reconciliation ran against the resolved payment.
          matchedAppliedCreditPayments: 1,
          matchedAllocatedPayments: 1,
          updatedAppliedPayments: 1,
        }),
      }),
    );
  });

  it("MUTATION #4712: a note resolved only through local provenance links the booking it was applied to as no account-credit note, and never recounts it as refunded", async () => {
    await mockAdminRemainderNoteEvent();

    await expect(processStoredXeroInboundEvents()).resolves.toMatchObject({ succeeded: 1, failed: 0 });

    // The credit was spent on pay_admin_1's booking, not raised for it: an
    // ACCOUNT_CREDIT_NOTE link there would block that booking's own
    // cancellation note (see the outbox test of the same number).
    expect(mocks.upsertXeroObjectLink).not.toHaveBeenCalledWith(expect.objectContaining({ role: "ACCOUNT_CREDIT_NOTE" }));
    expect(mocks.upsertXeroObjectLink).not.toHaveBeenCalledWith(expect.objectContaining({ localModel: "Payment", localId: "pay_admin_1", xeroObjectType: "CREDIT_NOTE" }));
    // Nor is the note counted as money paid back on it.
    expect(mocks.paymentUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ refundedAmountCents: expect.anything() }) }));
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({ responsePayload: expect.objectContaining({ matchedAccountCreditPayments: 0, matchedAppliedCreditPayments: 1, matchedRefundedPayments: 0, matchedAllocatedPayments: 1 }) })
    );
    // The applied-credit repair is still attributed to the payment, in the audit only.
    expect(mocks.auditLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        entityType: "Payment",
        entityId: "pay_admin_1",
        metadata: expect.objectContaining({ source: "xero-inbound-credit-note", role: "APPLIED_CREDIT_ALLOCATION" }),
      }),
    });
  });

  it("recovers missing account-credit payment links from member credits during credit note reconciliation", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_5a",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_credit_recover_1",
        correlationKey: "corr_5a",
        payload: { resourceId: "cn_credit_recover_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_5a" });
    mocks.linkFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mocks.memberCreditFindMany.mockResolvedValue([
      {
        sourceBookingId: "book_credit_recover_1",
      },
    ]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_credit_recover_1",
          bookingId: "book_credit_recover_1",
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_credit_recover_1",
          bookingId: "book_credit_recover_1",
          booking: {
            memberId: "mem_credit_recover_1",
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_credit_recover_1",
          amountCents: 12000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
      ]);
    mocks.memberCreditUpdateMany.mockResolvedValue({ count: 0 });
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_credit_recover_1",
              creditNoteNumber: "CN-CREDIT-RECOVER-001",
              total: 97,
              appliedAmount: 0,
              remainingCredit: 97,
              allocations: [],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "Payment",
        localId: "pay_credit_recover_1",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn_credit_recover_1",
        role: "ACCOUNT_CREDIT_NOTE",
      })
    );
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_credit_recover_1" },
      data: {
        refundedAmountCents: 9700,
        status: "PARTIALLY_REFUNDED",
      },
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          matchedAccountCreditPayments: 1,
          matchedRefundedPayments: 1,
          updatedRefundedPayments: 1,
        }),
      })
    );
  });

  it("reconciles modification credit note allocations into local refunded payment state", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_5b",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_mod_1",
        correlationKey: "corr_5b",
        payload: { resourceId: "cn_mod_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_5b" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "BookingModification",
          localId: "mod_1",
          xeroObjectType: "CREDIT_NOTE",
          role: "MODIFICATION_CREDIT_NOTE",
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          localId: "pay_mod_1",
          xeroObjectId: "alloc_mod_1",
          metadata: {
            creditNoteId: "cn_mod_1",
            amountCents: 2500,
          },
        },
      ]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_mod_1",
          xeroInvoiceId: "inv_mod_1",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_mod_1",
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
      ]);
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_mod_1",
              creditNoteNumber: "CN-MOD-001",
              total: 25,
              appliedAmount: 25,
              remainingCredit: 0,
              allocations: [
                {
                  amount: 25,
                  invoice: { invoiceID: "inv_mod_1" },
                },
              ],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_mod_1" },
      data: {
        refundedAmountCents: 2500,
        status: "PARTIALLY_REFUNDED",
      },
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          matchedRefundedPayments: 1,
          updatedRefundedPayments: 1,
        }),
      })
    );
  });

  it("recovers missing modification credit note links from the outbound operation ledger", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_5d",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_mod_recover_1",
        correlationKey: "corr_5d",
        payload: { resourceId: "cn_mod_recover_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_5d" });
    mocks.linkFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          localId: "pay_mod_recover_1",
          xeroObjectId: "alloc_mod_recover_1",
          metadata: {
            creditNoteId: "cn_mod_recover_1",
            amountCents: 2500,
          },
        },
      ]);
    mocks.xeroSyncOperationFindMany.mockResolvedValue([
      {
        localModel: "BookingModification",
        localId: "mod_recover_1",
      },
    ]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_mod_recover_1",
          xeroInvoiceId: "inv_mod_recover_1",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_mod_recover_1",
          amountCents: 10000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
      ]);
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_mod_recover_1",
              creditNoteNumber: "CN-MOD-RECOVER-001",
              total: 25,
              appliedAmount: 25,
              remainingCredit: 0,
              allocations: [
                {
                  amount: 25,
                  invoice: { invoiceID: "inv_mod_recover_1" },
                },
              ],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // #5251: a missing note link changes whether the note counts, so it is written on the transaction holding its Payment rows.
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "BookingModification",
        localId: "mod_recover_1",
        xeroObjectType: "CREDIT_NOTE",
        xeroObjectId: "cn_mod_recover_1",
        role: "MODIFICATION_CREDIT_NOTE",
      }),
      { store: expect.anything() },
    );
    // #4447: the allocation is written inside the row lock, on that transaction.
    expect(mocks.upsertXeroObjectLink).toHaveBeenCalledWith(
      expect.objectContaining({
        localModel: "BookingModification",
        localId: "mod_recover_1",
        xeroObjectType: "ALLOCATION",
        role: "MODIFICATION_CREDIT_NOTE_ALLOCATION",
      }),
      { store: expect.anything() },
    );
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_mod_recover_1" },
      data: {
        refundedAmountCents: 2500,
        status: "PARTIALLY_REFUNDED",
      },
    });
  });

  it("clears refunded payment state when a modification credit note is voided", async () => {
    // A captured payment: the void un-refunds it to SUCCEEDED (#3979 keeps a
    // never-captured one in its uncaptured state instead).
    mocks.paymentTransactionFindMany.mockResolvedValue([
      { kind: "PRIMARY", status: "PARTIALLY_REFUNDED", createdAt: new Date("2026-06-01T00:00:00.000Z") },
    ]);
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_5c",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_mod_void_1",
        correlationKey: "corr_5c",
        payload: { resourceId: "cn_mod_void_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_5c" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "BookingModification",
          localId: "mod_1",
          xeroObjectType: "CREDIT_NOTE",
          role: "MODIFICATION_CREDIT_NOTE",
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_mod_void_1",
          xeroInvoiceId: "inv_mod_void_1",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_mod_void_1",
          amountCents: 10000,
          refundedAmountCents: 2500,
          status: "PARTIALLY_REFUNDED",
          // #3979: the un-refund guard reads it (an organiser child is skipped).
          booking: { organiserSettled: false },
        },
      ]);
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_mod_void_1",
              creditNoteNumber: "CN-MOD-VOID-001",
              status: "VOIDED",
              total: 25,
              appliedAmount: 25,
              remainingCredit: 0,
              allocations: [
                {
                  amount: 25,
                  invoice: { invoiceID: "inv_mod_void_1" },
                },
              ],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_mod_void_1" },
      data: {
        refundedAmountCents: 0,
        status: "SUCCEEDED",
      },
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          matchedRefundedPayments: 1,
          updatedRefundedPayments: 1,
        }),
      })
    );
  });

  it("reconciles account-credit note allocations into local applied-credit ledger state", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_6",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_credit_alloc_1",
        correlationKey: "corr_6",
        payload: { resourceId: "cn_credit_alloc_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_6" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_credit_source_1",
          xeroObjectType: "CREDIT_NOTE",
          role: "ACCOUNT_CREDIT_NOTE",
        },
      ])
      .mockResolvedValueOnce([
        {
          localId: "pay_credit_source_1",
          xeroObjectId: "cn_credit_alloc_1",
          metadata: {
            total: 97,
            status: "AUTHORISED",
          },
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_booking_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_credit_source_1",
          bookingId: "bk123456789",
          booking: {
            memberId: "mem_credit_1",
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_credit_source_1",
          amountCents: 12000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_booking_1",
          bookingId: "bk234567890",
          amountCents: 12000,
          creditAppliedCents: 0,
          booking: {
            memberId: "mem_credit_1",
          },
        },
      ]);
    // The applied-credit repair re-reads the payment's current creditAppliedCents
    // under the advisory lock before comparing against the aggregated total.
    mocks.paymentFindUnique.mockResolvedValue({ creditAppliedCents: 0 });
    mocks.memberCreditNoteAllocationAggregate.mockResolvedValue({
      _sum: { amountCents: 2500 },
    });
    mocks.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -2500 } })
      .mockResolvedValueOnce({ _sum: { amountCents: 7200 } })
      .mockResolvedValue({ _sum: { amountCents: -2500 } });
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_credit_alloc_1",
              creditNoteNumber: "CN-AC-ALLOC-001",
              total: 97,
              appliedAmount: 25,
              remainingCredit: 72,
              allocations: [
                {
                  amount: 25,
                  invoice: { invoiceID: "inv_booking_1" },
                },
              ],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    const result = await processStoredXeroInboundEvents();
    expect(result).toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: {
        memberId: "mem_credit_1",
        amountCents: -2500,
        type: "BOOKING_APPLIED",
        description: "Applied to booking bk234567",
        appliedToBookingId: "bk234567890",
        xeroCreditNoteId: "cn_credit_alloc_1",
      },
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_booking_1" },
      data: {
        creditAppliedCents: 2500,
      },
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_credit_source_1" },
      data: {
        refundedAmountCents: 9700,
        status: "PARTIALLY_REFUNDED",
      },
    });
    expect(mocks.completeXeroSyncOperation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "op_1" }),
      expect.objectContaining({
        responsePayload: expect.objectContaining({
          matchedRefundedPayments: 1,
          updatedRefundedPayments: 1,
          matchedAllocatedPayments: 1,
          createdAppliedCredits: 1,
          updatedAppliedCredits: 0,
          updatedAppliedPayments: 1,
          skippedAppliedCreditAllocations: 0,
        }),
      })
    );
  });

  it("reconciles deletion of the final account-credit allocation from the inbound provider response", async () => {
    mocks.inboundFindMany.mockResolvedValue([{
      id: "evt_delete_alloc",
      source: "webhook",
      eventCategory: "CREDIT_NOTE",
      eventType: "UPDATE",
      resourceId: "cn_credit_delete_alloc",
      correlationKey: "corr_delete_alloc",
      payload: { resourceId: "cn_credit_delete_alloc" },
    }]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_delete_alloc" });
    mocks.linkFindMany
      .mockResolvedValueOnce([{
        localModel: "Payment",
        localId: "pay_credit_source_1",
        xeroObjectType: "CREDIT_NOTE",
        role: "ACCOUNT_CREDIT_NOTE",
      }])
      // #4347: the stamp's check of the note's account-credit rows (none recorded: the reading is current).
      .mockResolvedValueOnce([])
      // The recount's reads, answered by what each asks (#5466 reads the note's owner and the edit notes of the
      // payments' bookings, so their order is not fixed): the links' decision finds the payment's account-credit row
      // (the note being synced, which it leaves to the recount); the recount's own reads of the note's rows, its
      // owner and its edit anchors find none, so the reading counts.
      .mockImplementation(async ({ where }: { where: { localId?: { in?: string[] }; role?: { in?: string[] } | string; xeroObjectId?: unknown; xeroObjectType?: string } }) => {
        if (where.xeroObjectType === "CREDIT_NOTE" && where.localId?.in && typeof where.role === "object" && where.role.in && where.xeroObjectId === undefined) {
          return [{ localId: "pay_credit_source_1", xeroObjectId: "cn_credit_delete_alloc", role: "ACCOUNT_CREDIT_NOTE", active: true, metadata: { total: 97, status: "AUTHORISED" } }];
        }
        // Provider allocations are now empty, but this still-active completion
        // link proves the note previously targeted inv_booking_1.
        if (where.xeroObjectType === "ALLOCATION" && typeof where.role === "object" && where.role.in?.includes("APPLIED_CREDIT_ALLOCATION")) {
          return [{ metadata: { creditNoteId: "cn_credit_delete_alloc", invoiceId: "inv_booking_1", amountCents: 2500 } }];
        }
        return [];
      });
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{
        id: "pay_credit_source_1",
        bookingId: "bk123456789",
        booking: { memberId: "mem_credit_1" },
      }])
      .mockResolvedValueOnce([{
        id: "pay_credit_source_1",
        amountCents: 12000,
        refundedAmountCents: 0,
        status: "SUCCEEDED",
      }])
      .mockResolvedValueOnce([{
        id: "pay_booking_1",
        bookingId: "bk234567890",
        xeroInvoiceId: "inv_booking_1",
        amountCents: 12000,
        creditAppliedCents: 2500,
        booking: { memberId: "mem_credit_1" },
      }]);
    // The live booking has no cancellation restore (`cancellationCreditRestoreWhere`,
    // ALP-916): only the applied-credit read finds the historical row.
    mocks.memberCreditFindMany.mockImplementation(async ({ where }: { where?: { OR?: Array<Record<string, unknown>> } }) =>
      where?.OR?.some((branch) => "restoredFromBookingId" in branch) ? [] : [{
        id: "historical_applied_1",
        amountCents: -2500,
        description: "Applied to booking bk234567",
        xeroCreditNoteId: "cn_credit_delete_alloc",
      }]);
    mocks.paymentFindUnique.mockResolvedValue({ creditAppliedCents: 2500 });
    mocks.memberCreditNoteAllocationAggregate.mockResolvedValue({
      _sum: { amountCents: 0 },
    });
    mocks.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -2500 } })
      .mockResolvedValue({ _sum: { amountCents: 0 } });
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: {
        accountingApi: {
          getCreditNote: vi.fn().mockResolvedValue({
            body: {
              creditNotes: [{
                creditNoteID: "cn_credit_delete_alloc",
                creditNoteNumber: "CN-AC-DELETE-001",
                total: 97,
                appliedAmount: 0,
                remainingCredit: 97,
                allocations: [],
                payments: [],
              }],
            },
          }),
        },
      },
      tenantId: "tenant_1",
    });

    await expect(processStoredXeroInboundEvents()).resolves.toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });
    expect(
      mocks.repairLegacyAppliedCreditNoteAllocationsForBooking,
    ).toHaveBeenCalledWith(
      "bk234567890",
      "inv_booking_1",
      expect.anything(),
      CLUB_FORMAT_TEST,
      {
        providerTarget: {
          xeroCreditNoteId: "cn_credit_delete_alloc",
          amountCents: 0,
          otherInvoices: [],
        },
        creditLedgerMemberId: "mem_credit_1",
      },
    );
    expect(mocks.memberCreditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        amountCents: 2500,
        xeroCreditNoteId: "cn_credit_delete_alloc",
      }),
    });
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_booking_1" },
      data: { creditAppliedCents: 0 },
    });
  });

  it("repairs applied-credit ledger state atomically under the advisory lock and writes the ledger's applied total", async () => {
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_clamp",
        source: "webhook",
        eventCategory: "CREDIT_NOTE",
        eventType: "UPDATE",
        resourceId: "cn_credit_clamp",
        correlationKey: "corr_clamp",
        payload: { resourceId: "cn_credit_clamp" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_clamp" });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_credit_source_1",
          xeroObjectType: "CREDIT_NOTE",
          role: "ACCOUNT_CREDIT_NOTE",
        },
      ])
      .mockResolvedValueOnce([
        {
          localId: "pay_credit_source_1",
          xeroObjectId: "cn_credit_clamp",
          metadata: {
            total: 97,
            status: "AUTHORISED",
          },
        },
      ])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_booking_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ]);
    mocks.paymentFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          id: "pay_credit_source_1",
          bookingId: "bk123456789",
          booking: {
            memberId: "mem_credit_1",
          },
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_credit_source_1",
          amountCents: 12000,
          refundedAmountCents: 0,
          status: "SUCCEEDED",
        },
      ])
      .mockResolvedValueOnce([
        {
          id: "pay_booking_1",
          bookingId: "bk234567890",
          // The applied-credit aggregate below (5000) exceeds this payment's
          // card amount (2000); the mirror is the ledger's 5000 (#3836), never
          // clipped to the card, nor to the booking's worth - a booking reduced
          // before #3809 keeps all its credit at a cancel.
          amountCents: 2000,
          creditAppliedCents: 0,
          booking: {
            memberId: "mem_credit_1",
          },
        },
      ]);
    mocks.paymentFindUnique.mockResolvedValue({ creditAppliedCents: 0 });
    mocks.memberCreditNoteAllocationAggregate.mockResolvedValue({
      _sum: { amountCents: 5000 },
    });
    mocks.memberCreditAggregate
      .mockResolvedValueOnce({ _sum: { amountCents: 0 } })
      .mockResolvedValueOnce({ _sum: { amountCents: -5000 } })
      .mockResolvedValueOnce({ _sum: { amountCents: 7200 } })
      .mockResolvedValue({ _sum: { amountCents: -5000 } });
    const accountingApi = {
      getCreditNote: vi.fn().mockResolvedValue({
        body: {
          creditNotes: [
            {
              creditNoteID: "cn_credit_clamp",
              creditNoteNumber: "CN-AC-CLAMP-001",
              total: 97,
              appliedAmount: 25,
              remainingCredit: 72,
              allocations: [
                {
                  amount: 25,
                  invoice: { invoiceID: "inv_booking_1" },
                },
              ],
              payments: [],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    const result = await processStoredXeroInboundEvents();
    expect(result).toEqual({
      found: 1,
      processed: 1,
      succeeded: 1,
      failed: 0,
      skipped: 0,
    });

    // The repair runs inside a per-payment transaction whose first statement is
    // the shared reconcile advisory lock.
    expect(mocks.transaction).toHaveBeenCalled();
    expect(mocks.txExecuteRaw).toHaveBeenCalled();
    expect(
      mocks.repairLegacyAppliedCreditNoteAllocationsForBooking,
    ).toHaveBeenCalledWith(
      "bk234567890",
      "inv_booking_1",
      expect.anything(),
      CLUB_FORMAT_TEST,
      {
        providerTarget: {
          xeroCreditNoteId: "cn_credit_clamp",
          amountCents: 2500,
          otherInvoices: [],
        },
        creditLedgerMemberId: "mem_credit_1",
      },
    );
    // The ledger's figure, not clipped to the card amount.
    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_booking_1" },
      data: {
        creditAppliedCents: 5000,
      },
    });
  });
});

describe("runXeroInboundReconciliationCycle", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // ALP-1131: every invoice's sync asks which payment holds it before Xero is read; none does here.
    mocks.appCashPaymentFindMany.mockResolvedValue([]);
    mocks.inboundUpdateMany.mockResolvedValue({ count: 1 });
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.processedCreate.mockRejectedValue({ code: "P2002" });
    // #2109 FIX-3 defaults (see the processStored describe for rationale).
    mocks.buildSubscriptionInvoiceMatchOptions.mockResolvedValue({
      accountCode: "203",
      itemCodes: [],
      primaryItemCode: null,
      textFallbackEnabled: true,
    });
    mocks.hasStrongSubscriptionInvoiceMatch.mockImplementation(
      (
        invoices: Array<{
          lineItems?: Array<{ accountCode?: string }>;
          reference?: string;
        }>,
      ) =>
        invoices.some(
          (invoice) =>
            invoice.lineItems?.some(
              (lineItem) => lineItem.accountCode === "203",
            ) ||
            (invoice.reference ?? "")
              .toLowerCase()
              .includes("annual member subscription"),
        ),
    );
    mocks.syncContactsFromXero.mockResolvedValue({
      created: [],
      updated: [{ memberId: "mem_1" }],
      skippedNoChanges: 1,
      skippedNoEmail: [],
      skippedOther: [],
      errors: [],
      total: 2,
    });
    mocks.refreshAllMembershipStatuses.mockResolvedValue({
      seasonYear: 2026,
      cursorFrom: "2026-04-14T00:00:00.000Z",
      cursorTo: "2026-04-14T00:05:00.000Z",
      changedInvoices: 1,
      changedInvoiceIds: [],
      affectedMembers: 1,
      checked: 1,
      updated: 1,
      errors: 0,
      errorDetails: [],
    });
  });

  it("a joining fee sweep that fails is reported and never fails the cycle (ALP-1394)", async () => {
    joiningFeeSweep.mockRejectedValueOnce(new Error("no database"));
    mocks.inboundFindMany.mockResolvedValue([]);
    const cycle = await runXeroInboundReconciliationCycle({ yearEndMonth: 3, includeContactReconciliation: false, includeMembershipReconciliation: false, includeInvoiceReconciliation: false, includeDeletedPaymentRecheck: false });
    expect(cycle.joiningFeeSweep).toEqual({ error: "no database" });
  });

  it("drains multiple inbound batches and runs the membership cursor reconcile", async () => {
    mocks.inboundFindMany
      .mockResolvedValueOnce([
        {
          id: "evt_1",
          source: "webhook",
          eventCategory: "CONTACT",
          eventType: "UPDATE",
          resourceId: "contact_1",
          correlationKey: "corr_1",
          payload: {},
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.xeroSyncCursorFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        cursorDateTime: new Date("2026-04-14T00:04:00.000Z"),
      })
      .mockResolvedValueOnce(null);

    await expect(
      runXeroInboundReconciliationCycle({
        batchSize: 1,
        maxBatches: 3,
        includeDeletedPaymentRecheck: false,
      })
    ).resolves.toEqual({
      deletedPaymentRecheck: null,
      joiningFeeSweep: { repaired: 0, read: 0, failed: 0 },
      partReadInvoiceNumbers: [],
      inbound: {
        batches: 2,
        found: 1,
        processed: 1,
        succeeded: 0,
        failed: 0,
        skipped: 1,
      },
      contactReconciliation: {
        cursorFrom: null,
        cursorTo: "2026-04-14T00:04:00.000Z",
        total: 2,
        created: 0,
        updated: 1,
        skippedNoChanges: 1,
        skippedNoEmail: 0,
        skippedOther: 0,
        errors: 0,
      },
      membershipReconciliation: {
        seasonYear: 2026,
        cursorFrom: "2026-04-14T00:00:00.000Z",
        cursorTo: "2026-04-14T00:05:00.000Z",
        changedInvoices: 1,
        changedInvoiceIds: [],
        affectedMembers: 1,
        checked: 1,
        updated: 1,
        errors: 0,
        errorDetails: [],
      },
      invoiceReconciliation: {
        processed: 0,
        succeeded: 0,
        failed: 0,
        errorDetails: [],
        skipped: true,
        reason:
          "No changed membership invoices required invoice-linked reconciliation.",
      },
    });

    expect(mocks.syncContactsFromXero).toHaveBeenCalledTimes(1);
    expect(mocks.refreshAllMembershipStatuses).toHaveBeenCalledWith(2026, { yearEndMonth: 3 });
  });

  it("re-checks links pending a deleted-payment check, and a failure never fails the cycle (#4531)", async () => {
    mocks.inboundFindMany.mockResolvedValue([]);
    mocks.xeroSyncCursorFindUnique.mockResolvedValue(null);
    mocks.linkFindMany.mockResolvedValue([]);
    mocks.xeroSyncCursorCreate.mockResolvedValue({});
    const options = {
      includeContactReconciliation: false,
      includeMembershipReconciliation: false,
      includeInvoiceReconciliation: false,
    };

    const result = await runXeroInboundReconciliationCycle(options);

    expect(result.deletedPaymentRecheck).toMatchObject({ candidatePayments: 0, xeroCalls: 0 });
    expect(mocks.linkFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ metadata: { path: ["deletionCheckPending"], equals: true } }) }),
    );
    expect(mocks.xeroSyncCursorCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ resourceType: "DELETED_PAYMENT_RECHECK", scope: "default" }) }),
    );

    mocks.linkFindMany.mockRejectedValue(new Error("db hiccup"));
    await expect(runXeroInboundReconciliationCycle(options)).resolves.toMatchObject({
      deletedPaymentRecheck: { error: "db hiccup" },
    });
  });

  it("skips duplicate contact and membership cursor refreshes when the cursors are still fresh", async () => {
    mocks.inboundFindMany.mockResolvedValue([]);
    mocks.xeroSyncCursorFindUnique
      .mockResolvedValueOnce({
        cursorDateTime: new Date("2026-04-14T00:10:00.000Z"),
        lastSuccessfulSyncAt: new Date(),
      })
      .mockResolvedValueOnce({
        cursorDateTime: new Date("2026-04-14T00:00:00.000Z"),
        lastSuccessfulSyncAt: new Date(),
      });

    await expect(
      runXeroInboundReconciliationCycle({
        seasonYear: 2026,
        includeDeletedPaymentRecheck: false,
      })
    ).resolves.toEqual({
      deletedPaymentRecheck: null,
      joiningFeeSweep: { repaired: 0, read: 0, failed: 0 },
      partReadInvoiceNumbers: [],
      inbound: {
        batches: 1,
        found: 0,
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      },
      contactReconciliation: {
        cursorFrom: "2026-04-14T00:10:00.000Z",
        cursorTo: null,
        total: 0,
        created: 0,
        updated: 0,
        skippedNoChanges: 0,
        skippedNoEmail: 0,
        skippedOther: 0,
        errors: 0,
        skipped: true,
        reason:
          "Contact cursor was refreshed recently; skipping duplicate incremental reconcile.",
      },
      membershipReconciliation: {
        seasonYear: 2026,
        cursorFrom: "2026-04-14T00:00:00.000Z",
        cursorTo: null,
        changedInvoices: 0,
        changedInvoiceIds: [],
        affectedMembers: 0,
        checked: 0,
        updated: 0,
        errors: 0,
        errorDetails: [],
        skipped: true,
        reason:
          "Membership cursor was refreshed recently; skipping duplicate incremental reconcile.",
      },
      invoiceReconciliation: {
        processed: 0,
        succeeded: 0,
        failed: 0,
        errorDetails: [],
        skipped: true,
        reason:
          "No changed membership invoices required invoice-linked reconciliation.",
      },
    });

    expect(mocks.syncContactsFromXero).not.toHaveBeenCalled();
    expect(mocks.refreshAllMembershipStatuses).not.toHaveBeenCalled();
  });

  it("reconciles changed membership invoices into linked invoice metadata", async () => {
    mocks.inboundFindMany.mockResolvedValue([]);
    mocks.xeroSyncCursorFindUnique
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({
        cursorDateTime: new Date("2026-04-14T00:04:00.000Z"),
      })
      .mockResolvedValueOnce(null);
    mocks.refreshAllMembershipStatuses.mockResolvedValue({
      seasonYear: 2026,
      cursorFrom: "2026-04-14T00:00:00.000Z",
      cursorTo: "2026-04-14T00:05:00.000Z",
      changedInvoices: 1,
      changedInvoiceIds: ["inv_1"],
      affectedMembers: 1,
      checked: 1,
      updated: 1,
      errors: 0,
      errorDetails: [],
    });
    mocks.linkFindMany
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany.mockResolvedValue([
      {
        id: "pay_1",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
      },
    ]);
    const accountingApi = {
      getInvoice: vi.fn().mockResolvedValue({
        body: {
          invoices: [
            {
              invoiceID: "inv_1",
              invoiceNumber: "INV-001",
              date: "2026-04-10",
              contact: { contactID: "contact_1" },
              lineItems: [{ accountCode: "203" }],
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(
      runXeroInboundReconciliationCycle({
        batchSize: 1,
        maxBatches: 1,
        includeDeletedPaymentRecheck: false,
      })
    ).resolves.toEqual({
      deletedPaymentRecheck: null,
      joiningFeeSweep: { repaired: 0, read: 0, failed: 0 },
      partReadInvoiceNumbers: [],
      inbound: {
        batches: 1,
        found: 0,
        processed: 0,
        succeeded: 0,
        failed: 0,
        skipped: 0,
      },
      contactReconciliation: {
        cursorFrom: null,
        cursorTo: "2026-04-14T00:04:00.000Z",
        total: 2,
        created: 0,
        updated: 1,
        skippedNoChanges: 1,
        skippedNoEmail: 0,
        skippedOther: 0,
        errors: 0,
      },
      membershipReconciliation: {
        seasonYear: 2026,
        cursorFrom: "2026-04-14T00:00:00.000Z",
        cursorTo: "2026-04-14T00:05:00.000Z",
        changedInvoices: 1,
        changedInvoiceIds: ["inv_1"],
        affectedMembers: 1,
        checked: 1,
        updated: 1,
        errors: 0,
        errorDetails: [],
      },
      invoiceReconciliation: {
        processed: 1,
        succeeded: 1,
        failed: 0,
        errorDetails: [],
      },
    });

    expect(mocks.paymentUpdate).toHaveBeenCalledWith({
      where: { id: "pay_1" },
      data: {
        xeroInvoiceId: "inv_1",
        xeroInvoiceNumber: "INV-001",
      },
    });
    expect(mocks.checkMembershipStatus).not.toHaveBeenCalled();
  });
});

describe("replayStoredXeroInboundEvent", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    // #3979: the settle's rows and the cross-check's reads, empty by default.
    mocks.txPaymentTransactionFindMany.mockResolvedValue([]);
    mocks.txBookingModificationFindMany.mockResolvedValue([]);
    mocks.txLinkFindMany.mockResolvedValue([]);
    mocks.memberCreditAggregate.mockResolvedValue({ _sum: { amountCents: null } });
    mocks.paymentTransactionFindMany.mockResolvedValue([]);
    mocks.txBookingEventFindFirst.mockResolvedValue(null);
    mocks.txBookingEventCreate.mockImplementation(async () => ({ id: "marker-3979" }));
    mocks.bookingEventUpdate.mockResolvedValue({});
    // #3979: the refunded-total repair's claim on what it read; the data it
    // writes is asserted through `paymentUpdate`, its guard in
    // xero-credit-note-repairs.test.ts.
    mocks.paymentUpdateMany.mockImplementation(async (args: { where: { id?: string }; data: unknown }) => {
      if (args.where.id) await mocks.paymentUpdate({ where: { id: args.where.id }, data: args.data });
      return { count: 1 };
    });
    mocks.inboundUpdateMany.mockResolvedValue({ count: 1 });
    mocks.xeroSyncOperationFindMany.mockResolvedValue([]);
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => Promise<unknown>) =>
      callback({
        $executeRaw: mocks.txExecuteRaw,
        $queryRaw: mocks.txExecuteRaw,
        lodge: {
          findFirst: mocks.lodgeFindFirst,
        },
        processedWebhookEvent: {
          deleteMany: mocks.processedDeleteMany,
        },
        xeroInboundEvent: {
          update: mocks.inboundUpdate,
        },
        payment: {
          findUnique: mocks.paymentFindUnique,
          update: mocks.paymentUpdate,
        },
        paymentTransaction: {
          updateMany: mocks.paymentTransactionUpdateMany,
          create: mocks.paymentTransactionCreate,
          findMany: mocks.txPaymentTransactionFindMany,
        },
        bookingModification: { findMany: mocks.txBookingModificationFindMany },
        xeroObjectLink: { findMany: mocks.txLinkFindMany },
        bookingEvent: { findFirst: mocks.txBookingEventFindFirst, create: mocks.txBookingEventCreate },
        // #3581: the paid-invoice path now posts its receipt to the booking
        // ledger inside this transaction.
        bookingLedgerLine: {
          findMany: async () => [],
          createMany: async ({ data }: { data: Array<Record<string, unknown>> }) => {
            mocks.ledgerWrites.push(...data);
            return { count: data.length };
          },
        },
        booking: {
          update: mocks.bookingUpdate,
          updateMany: mocks.bookingUpdateMany,
        },
        memberCredit: {
          findFirst: mocks.memberCreditFindFirst,
          findMany: mocks.memberCreditFindMany,
          create: mocks.memberCreditCreate,
          update: mocks.memberCreditUpdate,
          aggregate: mocks.memberCreditAggregate,
        },
      })
    );
    mocks.startXeroSyncOperation.mockResolvedValue({ id: "op_replay" });
    // #2109 FIX-3 defaults (see the processStored describe for rationale).
    mocks.buildSubscriptionInvoiceMatchOptions.mockResolvedValue({
      accountCode: "203",
      itemCodes: [],
      primaryItemCode: null,
      textFallbackEnabled: true,
    });
    mocks.hasStrongSubscriptionInvoiceMatch.mockImplementation(
      (
        invoices: Array<{
          lineItems?: Array<{ accountCode?: string }>;
          reference?: string;
        }>,
      ) =>
        invoices.some(
          (invoice) =>
            invoice.lineItems?.some(
              (lineItem) => lineItem.accountCode === "203",
            ) ||
            (invoice.reference ?? "")
              .toLowerCase()
              .includes("annual member subscription"),
        ),
    );
  });

  it("replays a stored inbound event and clears the previous dedupe claim", async () => {
    const processedAt = new Date("2026-04-14T08:00:00Z");
    mocks.inboundFindUnique
      .mockResolvedValueOnce({
        id: "evt_replay",
        correlationKey: "corr_replay",
        status: "FAILED",
        errorMessage: "old failure",
        processedAt: null,
      })
      .mockResolvedValueOnce({
        id: "evt_replay",
        status: "PROCESSED",
        errorMessage: null,
        processedAt,
      });
    mocks.inboundFindMany.mockResolvedValue([
      {
        id: "evt_replay",
        source: "webhook",
        eventCategory: "PAYMENT",
        eventType: "UPDATE",
        resourceId: "pay_1",
        correlationKey: "corr_replay",
        payload: { resourceId: "pay_1" },
      },
    ]);
    mocks.processedCreate.mockResolvedValue({ id: "processed_replay" });
    mocks.linkFindMany
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        {
          localModel: "Payment",
          localId: "pay_1",
          xeroObjectType: "INVOICE",
          role: "PRIMARY_INVOICE",
        },
      ])
      .mockResolvedValueOnce([]);
    mocks.paymentFindMany.mockResolvedValue([
      {
        id: "pay_1",
        xeroInvoiceId: null,
        xeroInvoiceNumber: null,
      },
    ]);
    mocks.subscriptionFindMany.mockResolvedValue([]);
    const accountingApi = {
      getPayment: vi.fn().mockResolvedValue({
        body: {
          payments: [
            {
              paymentID: "pay_1",
              amount: 42,
              invoiceNumber: "INV-042",
              invoice: {
                invoiceID: "inv_42",
                invoiceNumber: "INV-042",
              },
            },
          ],
        },
      }),
    };
    mocks.getAuthenticatedXeroClient.mockResolvedValue({
      xero: { accountingApi },
      tenantId: "tenant_1",
    });

    await expect(replayStoredXeroInboundEvent("evt_replay")).resolves.toEqual({
      result: {
        found: 1,
        processed: 1,
        succeeded: 1,
        failed: 0,
        skipped: 0,
      },
      event: {
        id: "evt_replay",
        status: "PROCESSED",
        errorMessage: null,
        processedAt,
      },
    });

    expect(mocks.processedDeleteMany).toHaveBeenCalledWith({
      where: {
        eventId: "corr_replay",
        source: "xero",
      },
    });
    expect(mocks.inboundUpdate).toHaveBeenCalledWith({
      where: {
        id: "evt_replay",
      },
      data: {
        status: "RECEIVED",
        errorMessage: null,
        processedAt: null,
      },
    });
  });

  it("rejects replay when the event is already processing", async () => {
    mocks.inboundFindUnique.mockResolvedValue({
      id: "evt_processing",
      correlationKey: "corr_processing",
      status: "PROCESSING",
      errorMessage: null,
      processedAt: null,
    });

    await expect(replayStoredXeroInboundEvent("evt_processing")).rejects.toMatchObject({
      name: "XeroInboundReplayError",
      message: "This inbound event is already being processed.",
      status: 409,
    } satisfies Partial<XeroInboundReplayError>);

    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it("allows an operator to take over a stale PROCESSING event (issue #819/#815)", async () => {
    // Claimed PROCESSING 30 minutes ago, well past the staleness threshold, so
    // the worker is presumed dead and the row should be recoverable.
    const staleClaimedAt = new Date(Date.now() - 30 * 60_000);
    mocks.inboundFindUnique
      .mockResolvedValueOnce({
        id: "evt_stale",
        correlationKey: "corr_stale",
        status: "PROCESSING",
        errorMessage: null,
        processedAt: null,
        updatedAt: staleClaimedAt,
      })
      .mockResolvedValueOnce({
        id: "evt_stale",
        status: "RECEIVED",
        errorMessage: null,
        processedAt: null,
      });
    // Nothing is reprocessed in this focused test; we only assert the takeover
    // path resets the row instead of refusing it with a 409.
    mocks.inboundFindMany.mockResolvedValue([]);

    await expect(
      replayStoredXeroInboundEvent("evt_stale"),
    ).resolves.toMatchObject({
      event: { id: "evt_stale", status: "RECEIVED" },
    });

    // INV-INT-039: the reset goes through the guarded takeover helper the
    // automatic worker shares (which also clears the dedup row), never the
    // unguarded update a RECEIVED/FAILED replay uses.
    expect(staleTakeover.takeOverStaleProcessingXeroInboundEvent).toHaveBeenCalledWith(
      expect.objectContaining({ id: "evt_stale", correlationKey: "corr_stale" }),
    );
    expect(mocks.inboundUpdate).not.toHaveBeenCalled();
    expect(mocks.inboundFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ id: { in: ["evt_stale"] } }),
      }),
    );
  });

  it("MUTATION (#4921): a stale PROCESSING replay that loses the guarded takeover is refused with 409", async () => {
    mocks.inboundFindUnique.mockResolvedValueOnce({
      id: "evt_stale_lost",
      correlationKey: "corr_stale_lost",
      status: "PROCESSING",
      errorMessage: null,
      processedAt: null,
      updatedAt: new Date(Date.now() - 30 * 60_000),
    });
    // Another writer (the automatic worker) moved the row between our read and
    // the guarded reset.
    staleTakeover.takeOverStaleProcessingXeroInboundEvent.mockResolvedValueOnce(false);

    await expect(replayStoredXeroInboundEvent("evt_stale_lost")).rejects.toMatchObject({
      message: "This inbound event is already being processed.",
      status: 409,
    } satisfies Partial<XeroInboundReplayError>);

    expect(mocks.inboundFindMany).not.toHaveBeenCalled();
    expect(mocks.inboundUpdate).not.toHaveBeenCalled();
  });

  it("never asks the takeover helper about a PROCESSING row still inside the lease", async () => {
    mocks.inboundFindUnique.mockResolvedValueOnce({
      id: "evt_fresh",
      correlationKey: "corr_fresh",
      status: "PROCESSING",
      errorMessage: null,
      processedAt: null,
      updatedAt: new Date(Date.now() - 5 * 60_000),
    });

    await expect(replayStoredXeroInboundEvent("evt_fresh")).rejects.toMatchObject({ status: 409 });
    expect(staleTakeover.takeOverStaleProcessingXeroInboundEvent).not.toHaveBeenCalled();
  });
});

describe("processStoredXeroInboundEvents stale PROCESSING takeover (INV-INT-039, #4921)", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.inboundFindMany.mockResolvedValue([]);
  });

  it("takes over stale PROCESSING events, capped at the batch limit, before selecting the batch", async () => {
    staleTakeover.takeOverStaleProcessingXeroInboundEvents.mockResolvedValueOnce({
      takenOver: 2,
      lost: 0,
    });

    await processStoredXeroInboundEvents({ limit: 7 });

    expect(staleTakeover.takeOverStaleProcessingXeroInboundEvents).toHaveBeenCalledWith({ limit: 7 });
    const takeoverOrder =
      staleTakeover.takeOverStaleProcessingXeroInboundEvents.mock.invocationCallOrder[0];
    const selectOrder = mocks.inboundFindMany.mock.invocationCallOrder[0];
    expect(takeoverOrder).toBeLessThan(selectOrder);
  });

  it("counts a takeover another writer won as skipped", async () => {
    staleTakeover.takeOverStaleProcessingXeroInboundEvents.mockResolvedValueOnce({
      takenOver: 1,
      lost: 2,
    });

    await expect(processStoredXeroInboundEvents({ limit: 5 })).resolves.toMatchObject({
      found: 0,
      processed: 0,
      skipped: 2,
    });
  });

  it("an officer's replay of named events runs no sweep of other stale rows", async () => {
    await processStoredXeroInboundEvents({ limit: 1, eventIds: ["evt_named"] });

    expect(staleTakeover.takeOverStaleProcessingXeroInboundEvents).not.toHaveBeenCalled();
  });
});
