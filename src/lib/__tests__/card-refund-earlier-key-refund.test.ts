import type { Prisma } from "@prisma/client";
import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import { earlierKeyRefundsToHold, refundSpentOnAnotherRow, type CardRefundSenderRow } from "@/lib/card-refund-earlier-key-refund";
import { buildCardRefundOwedAfterUndoRecoveryKey, buildCardRefundStillOwedRecoveryKey } from "@/lib/card-refund-still-owed-keys";
import { cardRefundOperationStripeKeyPrefix } from "@/lib/card-refund-stripe-key-prefix";
import { buildCardRefundFailedLaterRecoveryKey, cardRefundOperationRefundMetadata, refundSliceStripeIdempotencyKey } from "@/lib/payment-recovery-keys";
import type { RefundAllocationSlice } from "@/lib/payment-transactions";
import { REFUND_SLICE_KEY_METADATA } from "@/lib/refund-slice-evidence";

/**
 * #5535 (INV-PAY-147): which counted refunds hold a card refund row. The money and the locks are proved on real
 * PostgreSQL in `card-refund-earlier-key.realdb.test.ts`; each condition of the rule is pinned here on its own.
 */
const OWED = 4_000;
const slice = (overrides: Partial<RefundAllocationSlice> = {}): RefundAllocationSlice => ({ paymentTransactionId: "charge", amountCents: OWED, ...overrides });
type RowOverrides = Partial<Omit<CardRefundSenderRow, "allocationPlan">> & { allocationPlan?: RefundAllocationSlice[] };
const row = (id: string, { allocationPlan = [slice()], ...overrides }: RowOverrides = {}): CardRefundSenderRow => ({
  id,
  type: "REFUND_BOOKING_MODIFICATION",
  idempotencyKey: `recovery_${id}`,
  stripeKeyPrefix: `modify_dates_refund_${id}`,
  bookingId: "booking",
  allocationPlan: allocationPlan as unknown as Prisma.JsonArray,
  ...overrides,
});
/** The cancellation's row: its refunds carry their own metadata, unlike an edit's. */
const cancellation = (allocationPlan: RefundAllocationSlice[] = [slice()]) =>
  row("cancel", { idempotencyKey: "booking_cancel_refund_recovery_booking", stripeKeyPrefix: null, allocationPlan });
/** The row a refund's later failure raised. */
const raisedFor = (refundId: string, made?: string) =>
  row("raised", { idempotencyKey: buildCardRefundFailedLaterRecoveryKey(refundId), stripeKeyPrefix: `card_refund_failed_later_${refundId}`, allocationPlan: [slice(made ? { madeByOperationId: made } : {})] });
const refund = (id: string, metadata: Record<string, string> = {}, amount = OWED) => ({ id, amount, metadata }) as unknown as Stripe.Refund;
const unstamped = (id: string, maker: CardRefundSenderRow, amount?: number) => refund(id, cardRefundOperationRefundMetadata(maker), amount);
const stamped = (id: string, maker: CardRefundSenderRow, metadata = cardRefundOperationRefundMetadata(maker)) =>
  refund(id, { ...metadata, [REFUND_SLICE_KEY_METADATA]: refundSliceStripeIdempotencyKey(cardRefundOperationStripeKeyPrefix(maker), slice()) });

/** What holds `sending`: `failed` refunds are listed by Stripe but do not count, `counted` ones do both. */
function holds(sending: CardRefundSenderRow, others: CardRefundSenderRow[], counted: Stripe.Refund[], failed: Stripe.Refund[] = [], carriedFrom: Record<string, string> = {}) {
  return earlierKeyRefundsToHold({
    operationId: sending.id,
    plan: sending.allocationPlan as unknown as RefundAllocationSlice[],
    paymentTransactionId: "charge",
    rows: [sending, ...others],
    carriedFrom: new Map(Object.entries(carriedFrom)),
    listed: [...counted, ...failed],
    counted,
  });
}

describe("the app's own refund with no slice key", () => {
  const cancel = cancellation();
  const raised = raisedFor("re_dashboard", "cancel");
  const dashboard = refund("re_dashboard");

  it("holds when a row before this one sends that metadata and those cents", () => {
    expect(holds(raised, [cancel], [unstamped("re_app", cancel)], [dashboard])).toEqual(["re_app"]);
  });
  it("sends when its cents differ", () => {
    expect(holds(raised, [cancel], [unstamped("re_app", cancel, OWED - 1)], [dashboard])).toEqual([]);
  });
  it("sends when a slice is already marked with it", () => {
    expect(holds(raised, [cancel, row("other", { allocationPlan: [slice({ madeRefundId: "re_app" })] })], [unstamped("re_app", cancel)], [dashboard])).toEqual([]);
  });
  it("sends when only a row of another debt sends that metadata", () => {
    const edit = row("edit");
    expect(holds(raised, [cancel, edit], [unstamped("re_app", edit)], [dashboard])).toEqual([]);
  });
  it("holds the row itself only once a failure moved its slice", () => {
    expect(holds(cancellation(), [], [unstamped("re_app", cancel)], [dashboard])).toEqual([]);
    expect(holds(cancellation([slice({ failedRefundIds: ["re_dashboard"] })]), [], [unstamped("re_app", cancel)], [dashboard])).toEqual(["re_app"]);
  });
});

describe("a refund whose slice key no row of this debt builds", () => {
  const cancel = cancellation();
  const raised = raisedFor("re_failed", "cancel");
  /** A row of another booking's shape: nothing the payment holds builds this key. */
  const gone = row("gone");
  const edit = row("edit");

  it("sends when the move is proved: the failed refund was made outside the app", () => {
    expect(holds(raised, [cancel], [stamped("re_app", gone)], [refund("re_failed")])).toEqual([]);
  });
  it.each([
    ["the failed refund is the app's and names no row", [unstamped("re_failed", cancel)]],
    ["the failed refund carries only a slice key, which no row here builds", [stamped("re_failed", row("lost"), {})]],
    ["Stripe does not list the failed refund", []],
  ])("holds when %s", (_why, failed) => {
    expect(holds(raised, [cancel], [stamped("re_app", gone)], failed)).toEqual(["re_app"]);
  });
  it("sends when a row that cannot have made the failed refund builds the key", () => {
    expect(holds(raised, [cancel, edit], [stamped("re_app", edit)], [unstamped("re_failed", cancel)])).toEqual([]);
  });
  it("holds when the row that builds it may have made the failed refund, or that refund is not listed", () => {
    const guess = raisedFor("re_failed");
    expect(holds(guess, [cancel, edit], [stamped("re_app", edit)], [unstamped("re_failed", edit)])).toEqual(["re_app"]);
    expect(holds(guess, [cancel, edit], [stamped("re_app", edit)], [])).toEqual(["re_app"]);
  });
  it("holds a row re-planned for a failed refund another row made", () => {
    const replanned = cancellation([slice({ failedRefundIds: ["re_failed"] })]);
    expect(holds(replanned, [edit], [stamped("re_app", gone)], [stamped("re_failed", edit)])).toEqual(["re_app"]);
    expect(holds(replanned, [edit], [stamped("re_app", gone)], [stamped("re_failed", replanned)])).toEqual([]);
  });
});

describe("a refund whose slice key a row of this debt builds", () => {
  const cancel = cancellation();
  const raised = raisedFor("re_dashboard", "cancel");

  it("holds one, or several, marked or not", () => {
    const marked = cancellation([slice({ madeRefundId: "re_app" })]);
    const app = stamped("re_app", cancel);
    expect(holds(raised, [marked], [app], [refund("re_dashboard")])).toEqual(["re_app"]);
    expect(holds(raised, [cancel], [app, stamped("re_app2", raised)], [refund("re_dashboard")])).toEqual(["re_app", "re_app2"]);
  });
  it("ignores a refund this plan is marked with, and a slice already made", () => {
    const made = { ...raised, allocationPlan: row("plan", { allocationPlan: [slice({ madeRefundId: "re_mine" })] }).allocationPlan };
    expect(holds(made, [cancel], [stamped("re_app", cancel), stamped("re_mine", cancel)], [refund("re_dashboard")])).toEqual([]);
  });
});

/** An Undo of a closed match, and a part "Paid another way" close, move the debt with no refund failing (INV-PAY-176, INV-PAY-122). */
describe("a debt owed again on a row of its own", () => {
  const first = cancellation([slice({ owedAgain: true })]);
  const UNDONE = buildCardRefundOwedAfterUndoRecoveryKey("answer1");
  const PART = buildCardRefundStillOwedRecoveryKey("record1");
  const owedAgain = (key: string, id: string, allocationPlan: RefundAllocationSlice[]) => row(id, { idempotencyKey: key, stripeKeyPrefix: key, allocationPlan });
  const undone = owedAgain(UNDONE, "undone", [slice({ undoneRefundId: "re_first" })]);
  const link = { [UNDONE]: "cancel" };

  it("MUTATION: holds on the first row's own refund, with its slice key or its metadata alone", () => {
    expect(holds(undone, [first], [stamped("re_app", first)], [], link)).toEqual(["re_app"]);
    expect(holds(undone, [first], [unstamped("re_app", first)], [], link)).toEqual(["re_app"]);
    expect(holds(undone, [first], [stamped("re_app", first)])).toEqual([]); // what finds it is the link
  });
  it("MUTATION: holds a row raised when the refund that paid it failed, through a chain of Undos", () => {
    const NEXT = buildCardRefundOwedAfterUndoRecoveryKey("answer2");
    const second = owedAgain(NEXT, "second", [slice({ madeRefundId: "re_dashboard" })]);
    const raised = raisedFor("re_dashboard", "second");
    const chain = { ...link, [NEXT]: "undone" };
    expect(holds(raised, [second, undone, first], [stamped("re_app", first)], [refund("re_dashboard")], chain)).toEqual(["re_app"]);
    expect(holds(raised, [second, undone, first], [stamped("re_app", undone)], [refund("re_dashboard")], chain)).toEqual(["re_app"]);
  });
  it("MUTATION: holds the rest a part close left, on the whole refund the closed row sent", () => {
    const rest = owedAgain(PART, "rest", [slice({ amountCents: 1_500 })]);
    const closed = cancellation();
    expect(holds(rest, [closed], [stamped("re_app", closed)], [], { [PART]: "cancel" })).toEqual(["re_app"]);
    expect(holds(rest, [closed], [unstamped("re_app", closed)], [], { [PART]: "cancel" })).toEqual(["re_app"]);
  });
  it("MUTATION: sends the rest beside a refund that paid another slice of the closed row", () => {
    const rest = owedAgain(PART, "rest", [slice({ amountCents: 1_500 })]);
    const closed = cancellation([slice({ madeRefundId: "re_app" }), slice({ amountCents: 2_500 })]);
    expect(holds(rest, [closed], [stamped("re_app", closed)], [], { [PART]: "cancel" })).toEqual([]);
  });
});

describe("a request the slice stood for before an answer cut it (ALP-1203)", () => {
  const whole = { paymentTransactionId: "charge", amountCents: 9_000, stripeKey: "modify_dates_refund_cut_charge_9000" };
  const cut = row("cut", { allocationPlan: [slice({ cutFrom: [whole] })] });
  const late = (key: string, amount = 9_000) => refund("re_late", { [REFUND_SLICE_KEY_METADATA]: key }, amount);

  it("MUTATION: holds on a refund made under it, in any generation, though its cents are not the slice's", () => {
    expect(holds(cut, [], [late(whole.stripeKey)])).toEqual(["re_late"]);
    expect(holds(cut, [], [late(`${whole.stripeKey}_refused1`)])).toEqual(["re_late"]);
    expect(holds(cut, [], [refund("re_late", cardRefundOperationRefundMetadata(cut), 9_000)])).toEqual(["re_late"]);
  });

  it("sends on another debt's refund, and on one of other cents that carries no key", () => {
    expect(holds(cut, [], [late("modify_dates_refund_other_charge_9000")])).toEqual([]);
    expect(holds(cut, [], [refund("re_late", cardRefundOperationRefundMetadata(cut), 8_000)])).toEqual([]);
  });
});

describe("a refund another row has already used (ALP-1203)", () => {
  const dated = (id: string, over: object = {}) => ({ ...row(id), createdAt: new Date("2026-06-20T00:00:00.000Z"), status: "SUCCEEDED", amountCents: OWED, ...over });
  const spent = (other: RefundAllocationSlice) => refundSpentOnAnotherRow({
    payment: { id: "pay", refundedAmountCents: OWED, refunds: [], transactions: [], dashboardRefundAnswers: [], recoveryOperations: [dated("sending", { status: "PROCESSING" }), dated("closed", { allocationPlan: [other] })] } as never,
    operationId: "sending", plan: [slice()], markedPlan: [slice({ madeRefundId: "re_app" })], refundId: "re_app",
  });

  it("MUTATION: is one a bank payment's close counted there, as it says on the slice, whatever is recorded since", () => {
    expect(spent(slice({ countedAtClose: "re_app" }))).toBe(true);
    expect(spent(slice({ countedAtClose: "re_app", madeRefundId: "re_late" }))).toBe(true);
    expect(spent(slice({ countedAtClose: "re_other" }))).toBe(false);
  });
});
