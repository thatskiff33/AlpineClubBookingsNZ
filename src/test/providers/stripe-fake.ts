import { createReplayWriter } from "./replay-write";

/** Narrow Stripe test double. Amounts use Stripe's integer minor units. */
type Intent = { id: string; memberId: string; amount: number; amount_received: number; status: "requires_capture" | "succeeded" | "canceled" };
/** `created` is Unix seconds from the (frozen) test clock, as Stripe stamps every refund. */
type Refund = { id: string; charge: string; payment_intent: string; amount: number; status: "pending" | "succeeded" | "failed"; origin: "api" | "dashboard"; created: number };
type Charge = { id: string; payment_intent: string; amount: number; amount_refunded: number; refunded: boolean; refunds: { data: Refund[]; has_more: false } };
type Event = { id: string; type: "payment_intent.succeeded" | "refund.updated" | "refund.created" | "refund.failed" | "charge.refunded"; data: { object: Intent | Refund | Charge } };
/** One `fee_details` component, as Stripe lists it on a balance transaction. */
type FeeDetail = { type: "stripe_fee" | "tax"; amount: number; currency: "nzd"; description: string; application: null };
/**
 * A balance transaction (#5069): one movement of the club's Stripe balance. `source` is the id of what moved it, or
 * null for a Stripe fee or adjustment with none; `paidOutBy` is the automatic payout that swept it (not a Stripe field:
 * the transport answers a payout's listing from it).
 */
type BalanceTransaction = {
  id: string; type: "charge" | "refund" | "refund_failure" | "payout" | "payout_failure" | "stripe_fee" | "adjustment";
  reporting_category: "charge" | "refund" | "refund_failure" | "payout" | "payout_reversal" | "fee" | "other_adjustment" | "dispute";
  amount: number; fee: number; net: number; currency: "nzd"; fee_details: FeeDetail[]; source: string | null; created: number;
  paidOutBy: string | null;
};
type Payout = {
  id: string; amount: number; currency: "nzd"; status: "pending" | "in_transit" | "paid" | "failed" | "canceled"; automatic: boolean;
  arrival_date: number; created: number; failure_balance_transaction: string | null;
  reconciliation_status: "not_applicable" | "in_progress" | "completed";
};
/** A dispute's balance-transaction source; only what the app reads from it. */
type Dispute = { id: string; charge: string; payment_intent: string; amount: number };

export class StripeFakeError extends Error {
  readonly type = "StripeInvalidRequestError";
  constructor(readonly code: string, message: string) { super(message); }
}

export class StripeFake {
  /** A prefix for minted ids, so a suite sharing a database owns distinct rows. */
  constructor(private readonly idPrefix = "") {}

  private intents = new Map<string, Intent>();
  private refunds = new Map<string, Refund>();
  private events: Event[] = [];
  private balanceTransactions: BalanceTransaction[] = [];
  private payouts = new Map<string, Payout>();
  private disputes = new Map<string, Dispute>();
  /** Seconds added to the (frozen) test clock, so a suite can space Stripe's `created` stamps apart. */
  private offsetSeconds = 0;
  private readonly write = createReplayWriter(() => new StripeFakeError("idempotency_error", "Parameters differ from the original request"));

  private cents(amount: number) {
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new StripeFakeError("parameter_invalid_integer", "Amount must be positive integer cents");
  }

  private intent(id: string) {
    const intent = this.intents.get(id);
    if (!intent) throw new StripeFakeError("resource_missing", "No such payment_intent");
    return intent;
  }

  createIntent(key: string, memberId: string, amount: number) {
    return this.write(key, ["intent", memberId, amount], () => {
      this.cents(amount);
      const intent: Intent = { id: `${this.idPrefix}intent-${this.intents.size + 1}`, memberId, amount, amount_received: 0, status: "requires_capture" };
      this.intents.set(intent.id, intent);
      return intent;
    });
  }

  private emit(type: Event["type"], object: Intent | Refund | Charge) {
    this.events.push({ id: `${this.idPrefix}event-${this.events.length + 1}`, type, data: { object: structuredClone(object) } });
  }

  capture(key: string, id: string, amount: number) {
    return this.write(key, ["capture", id, amount], () => {
      this.cents(amount);
      const intent = this.intent(id);
      if (intent.status !== "requires_capture") throw new StripeFakeError("payment_intent_unexpected_state", "PaymentIntent is not capturable");
      if (amount > intent.amount) throw new StripeFakeError("amount_too_large", "Capture exceeds authorised amount");
      intent.amount_received = amount;
      intent.status = "succeeded";
      this.emit("payment_intent.succeeded", intent);
      this.move("charge", "charge", amount, `charge-${intent.id}`, stripeFeeDetails(amount));
      return intent;
    });
  }

  cancel(id: string) {
    const intent = this.intent(id);
    if (intent.status !== "requires_capture") throw new StripeFakeError("payment_intent_unexpected_state", "PaymentIntent cannot be canceled");
    intent.status = "canceled";
  }

  /** Charge payload subset consumed by the application's refund webhook. */
  private refundedCharge(intent: Intent): Charge {
    const refunds = [...this.refunds.values()].filter(r => r.payment_intent === intent.id);
    const amount = refunds.filter(r => r.status !== "failed").reduce((n, r) => n + r.amount, 0);
    return { id: `charge-${intent.id}`, payment_intent: intent.id, amount: intent.amount_received,
      amount_refunded: amount, refunded: amount === intent.amount_received,
      refunds: { data: refunds, has_more: false } };
  }

  private createRefund(id: string, amount: number, status: Refund["status"], origin: Refund["origin"], feeReturned = 0) {
    this.cents(amount);
    const intent = this.intent(id);
    if (intent.status !== "succeeded") throw new StripeFakeError("payment_intent_unexpected_state", "PaymentIntent has not been captured");
    const reserved = [...this.refunds.values()].filter(r => r.payment_intent === id && r.status !== "failed").reduce((n, r) => n + r.amount, 0);
    if (amount > intent.amount_received - reserved) throw new StripeFakeError(reserved === intent.amount_received ? "charge_already_refunded" : "amount_too_large", "Refund exceeds unrefunded capture");
    const refund: Refund = { id: `${this.idPrefix}refund-${this.refunds.size + 1}`, charge: `charge-${id}`, payment_intent: id, amount, status, origin, created: this.now() };
    this.refunds.set(refund.id, refund);
    // #4520: Stripe can give part of its fee back on a refund, a negative fee on the refund's transaction.
    this.move("refund", "refund", -amount, refund.id, feeReturned === 0 ? []
      : [{ type: "stripe_fee", amount: -feeReturned, currency: "nzd", description: "Stripe processing fees", application: null }]);
    this.emit("refund.created", refund);
    this.emit("charge.refunded", this.refundedCharge(intent));
    return refund;
  }

  refund(key: string, id: string, amount: number, status: "pending" | "succeeded" = "succeeded") {
    return this.write(key, ["refund", id, amount, status], () => this.createRefund(id, amount, status, "api"));
  }

  /** A refund on which Stripe gives `feeReturned` cents of its fee back (#4520). */
  refundReturningFee(key: string, id: string, amount: number, feeReturned: number) {
    this.cents(feeReturned);
    return this.write(key, ["refund", id, amount, "succeeded", feeReturned], () => this.createRefund(id, amount, "succeeded", "api", feeReturned));
  }

  dashboardRefund(id: string, amount: number) {
    return structuredClone(this.createRefund(id, amount, "succeeded", "dashboard"));
  }

  /** Stripe can fail an apparently successful refund asynchronously. */
  failRefund(id: string) {
    const refund = this.refunds.get(id);
    if (!refund) throw new StripeFakeError("resource_missing", "No such refund");
    if (refund.status === "failed") return;
    refund.status = "failed";
    this.move("refund_failure", "refund_failure", refund.amount, refund.id);
    this.emit("refund.updated", refund);
    this.emit("refund.failed", refund);
  }

  succeedRefund(id: string) {
    const refund = this.refunds.get(id);
    if (!refund) throw new StripeFakeError("resource_missing", "No such refund");
    if (refund.status !== "pending") throw new StripeFakeError("refund_unexpected_state", "Refund is not pending");
    refund.status = "succeeded";
    this.emit("refund.updated", refund);
  }

  /** Moves the fake's clock on, for every `created` stamp after this. */
  advance(seconds: number) {
    this.offsetSeconds += seconds;
  }

  private now() {
    return Math.floor(Date.now() / 1000) + this.offsetSeconds;
  }

  private move(type: BalanceTransaction["type"], category: BalanceTransaction["reporting_category"], amount: number, source: string | null, feeDetails: FeeDetail[] = []) {
    const fee = feeDetails.reduce((n, d) => n + d.amount, 0);
    const txn: BalanceTransaction = { id: `${this.idPrefix}txn-${this.balanceTransactions.length + 1}`, type, reporting_category: category,
      amount, fee, net: amount - fee, currency: "nzd", fee_details: feeDetails, source, created: this.now(), paidOutBy: null };
    this.balanceTransactions.push(txn);
    return txn;
  }

  /** A Stripe fee charged on its own (Radar, a billing fee): it names no source. */
  stripeFee(amount: number) {
    this.cents(amount);
    return structuredClone(this.move("stripe_fee", "fee", -amount, null));
  }

  /** A balance adjustment Stripe made with no source the app knows, either way. */
  adjustment(amount: number) {
    if (!Number.isSafeInteger(amount) || amount === 0) throw new StripeFakeError("parameter_invalid_integer", "Amount must be non-zero integer cents");
    return structuredClone(this.move("adjustment", "other_adjustment", amount, null));
  }

  /** A dispute opened on a capture: the disputed amount and Stripe's dispute fee leave the balance at once. */
  dispute(intentId: string, amount: number, disputeFee = 2500) {
    this.cents(amount);
    const intent = this.intent(intentId);
    if (intent.status !== "succeeded" || amount > intent.amount_received) throw new StripeFakeError("payment_intent_unexpected_state", "Only captured money can be disputed");
    const dispute: Dispute = { id: `${this.idPrefix}dispute-${this.disputes.size + 1}`, charge: `charge-${intentId}`, payment_intent: intentId, amount };
    this.disputes.set(dispute.id, dispute);
    const fee: FeeDetail[] = [{ type: "stripe_fee", amount: disputeFee, currency: "nzd", description: "Dispute fee", application: null }];
    return structuredClone(this.move("adjustment", "dispute", -amount, dispute.id, fee));
  }

  /**
   * A payout to the bank, `pending` until settled. An automatic payout sweeps every balance transaction no payout has
   * yet, and Stripe can list them by it; a manual one is for the amount asked and Stripe lists nothing by it.
   */
  payout(key: string, options: { automatic: true } | { automatic: false; amount: number }) {
    return this.write(key, ["payout", options], () => {
      const swept = options.automatic ? this.balanceTransactions.filter(t => t.paidOutBy === null && t.type !== "payout") : [];
      const amount = options.automatic ? swept.reduce((n, t) => n + t.net, 0) : options.amount;
      this.cents(amount);
      const id = `${this.idPrefix}payout-${this.payouts.size + 1}`;
      const created = this.now();
      const payout: Payout = { id, amount, currency: "nzd", status: "pending", automatic: options.automatic,
        arrival_date: (Math.floor(created / 86_400) + 2) * 86_400, created, failure_balance_transaction: null,
        reconciliation_status: options.automatic ? "completed" : "not_applicable" };
      this.payouts.set(id, payout);
      const own = this.move("payout", "payout", -amount, id);
      for (const t of options.automatic ? [...swept, own] : []) t.paidOutBy = id;
      return structuredClone(payout);
    });
  }

  private payoutOf(id: string) {
    const payout = this.payouts.get(id);
    if (!payout) throw new StripeFakeError("resource_missing", "No such payout");
    return payout;
  }

  /** Moves a payout on: pending to in transit to paid. */
  settlePayout(id: string, status: "in_transit" | "paid") {
    const payout = this.payoutOf(id);
    if (!["pending", "in_transit"].includes(payout.status)) throw new StripeFakeError("payout_unexpected_state", "Payout has finished");
    payout.status = status;
  }

  /** The bank returned the payout: its amount comes back to the balance as a `payout_failure`. */
  failPayout(id: string) {
    const payout = this.payoutOf(id);
    if (payout.status === "failed" || payout.status === "canceled") throw new StripeFakeError("payout_unexpected_state", "Payout has finished");
    const returned = this.move("payout_failure", "payout_reversal", payout.amount, id);
    payout.status = "failed";
    payout.failure_balance_transaction = returned.id;
    return structuredClone(returned);
  }

  snapshot() {
    return structuredClone({ intents: [...this.intents.values()], refunds: [...this.refunds.values()], events: this.events,
      balanceTransactions: this.balanceTransactions, payouts: [...this.payouts.values()], disputes: [...this.disputes.values()] });
  }
}

/**
 * The fake's card fee: 2.7% plus 30c, rounded, and GST of 15% on it, as two `fee_details` components. Illustrative
 * only; nothing in the app works a fee out, it reads Stripe's.
 */
function stripeFeeDetails(amount: number): FeeDetail[] {
  const fee = Math.round((amount * 27) / 1000) + 30;
  return [
    { type: "stripe_fee", amount: fee, currency: "nzd", description: "Stripe processing fees", application: null },
    { type: "tax", amount: Math.round((fee * 15) / 100), currency: "nzd", description: "GST", application: null },
  ];
}
