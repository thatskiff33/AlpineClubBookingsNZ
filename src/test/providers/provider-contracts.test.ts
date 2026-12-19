import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type Stripe from "stripe";
import { describe, expect, it } from "vitest";
import synthetic from "./fixtures/provider-contracts.json";
import { StripeFake } from "./stripe-fake";
import { BankTransaction, CreditNote, Invoice, LineAmountTypes, ObjectSerializer } from "xero-node";
import { XeroFake } from "./xero-fake";
import { xeroTransport } from "./xero-transport";
import { invoiceWire, invoiceWireDueCents } from "./round-trip-harness";
import { scanForSecrets } from "@/lib/diagnostics/knowledge/secret-scan";
import { EMAIL_ADDRESS_VALUE_PATTERNS } from "@/lib/email-address-patterns";
import { STRIPE_XERO_SANDBOX_CAPTURE, type StripeXeroSandboxCapture } from "@/lib/stripe-xero-posting-release";

/**
 * Where the pinned expectations came from (#4908). `synthetic` fixtures are
 * hand-written from public docs and carry no capture data; `recorded-sandbox`
 * ones are sanitised sandbox replies and must say when they were captured,
 * against which API versions, and where the owner's review is recorded
 * (`docs/TESTING.md`, "Capturing sandbox fixtures").
 */
type Provenance = {
  kind: "synthetic" | "recorded-sandbox";
  capturedOn: string | null;
  apiVersions: { xero: string | null; stripe: string | null };
  reviewedIn: string | null;
};

/** The problems with a fixture file's provenance and content; empty when it is usable. */
function provenanceProblems(file: { provenance: Provenance }): string[] {
  const { kind, capturedOn, apiVersions, reviewedIn } = file.provenance;
  const problems: string[] = [];
  const captureFields = [capturedOn, apiVersions.xero, apiVersions.stripe, reviewedIn];
  if (kind === "synthetic") {
    if (captureFields.some((value) => value !== null)) problems.push("a synthetic fixture carries no capture date, API version or review");
  } else if (kind === "recorded-sandbox") {
    // Format only: the frozen test clock would date any real capture in the future.
    if (!capturedOn || !/^\d{4}-\d{2}-\d{2}$/.test(capturedOn)) problems.push("capturedOn must be a YYYY-MM-DD date");
    if (!apiVersions.xero || !apiVersions.stripe) problems.push("a recording names both providers' API versions");
    if (!reviewedIn || !/^#\d+$/.test(reviewedIn)) problems.push("reviewedIn names the issue or PR (#n) holding the owner's review");
  } else {
    problems.push(`unknown fixture kind ${String(kind)}`);
  }
  // Public repository: a recording keeps no address, secret or provider-minted id.
  const text = JSON.stringify(file);
  // The redactor's own email rule, so a URL-encoded address (`%40`) is caught too.
  if (EMAIL_ADDRESS_VALUE_PATTERNS.some((pattern) => pattern.test(text))) problems.push("an email address");
  // The bundle generator's scanner, plus prefixes it confirms by entropy but a fixture must never hold at all.
  if (scanForSecrets(text).length || /\b(?:sk|rk|pk)_(?:live|test)_|\bwhsec_|\bBearer\s|\beyJ[\w-]{8,}\.[\w-]{8,}\./i.test(text)) problems.push("a credential");
  if (/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(text)) problems.push("a Xero GUID; replace it with a local alias");
  if (/\b(?:pi|ch|py|re|txn|po|in|ii|sub|si|seti|cs|cus|acct|evt|pm|src|card|tok)_[A-Za-z0-9]{14,}\b/.test(text)) problems.push("a Stripe object id; replace it with a local alias");
  return problems;
}

/**
 * A reviewed sandbox recording, when one is committed beside the synthetic set,
 * replaces it with the same keys; otherwise the synthetic set runs. The suite's
 * title names the kind it ran.
 */
const RECORDED = join(import.meta.dirname, "fixtures", "provider-contracts.recorded-sandbox.json");
type Fixtures = typeof synthetic & { provenance: Provenance };
const fixtures: Fixtures = existsSync(RECORDED) ? JSON.parse(readFileSync(RECORDED, "utf8")) : synthetic;
const provenance = fixtures.provenance;

it("provider fixture provenance is complete for its kind and carries nothing private", () => {
  expect(synthetic.provenance.kind).toBe("synthetic");
  expect(provenanceProblems(synthetic as Fixtures)).toEqual([]);
  expect(provenanceProblems(fixtures)).toEqual([]);
  if (fixtures !== synthetic) expect(provenance.kind).toBe("recorded-sandbox");
  const recorded: Provenance = { kind: "recorded-sandbox", capturedOn: "2026-06-30", apiVersions: { xero: "2.0", stripe: "2026-05-28.basil" }, reviewedIn: "#4908" };
  expect(provenanceProblems({ provenance: recorded })).toEqual([]);
  expect(provenanceProblems({ provenance: { ...recorded, capturedOn: "2026-11-12" } })).toEqual([]);
  expect(provenanceProblems({ provenance: { ...recorded, capturedOn: "12/11/2026" } })).toEqual(["capturedOn must be a YYYY-MM-DD date"]);
  expect(provenanceProblems({ provenance: { ...recorded, apiVersions: { xero: "2.0", stripe: null }, reviewedIn: null } })).toHaveLength(2);
  expect(provenanceProblems({ provenance: { ...synthetic.provenance as Provenance, capturedOn: "2026-06-30" } })).toEqual(["a synthetic fixture carries no capture date, API version or review"]);
  expect(provenanceProblems({ provenance: synthetic.provenance as Provenance, contact: "someone@example.com", key: "sk_test_abc", tenant: "0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0", intent: "pi_3Q0abcdEFGH12345" } as { provenance: Provenance })).toEqual([
    "an email address", "a credential", "a Xero GUID; replace it with a local alias", "a Stripe object id; replace it with a local alias",
  ]);
  // A Xero access token (a JWT), a scanner-only shape, and the Stripe ids a capture also mints.
  const withField = (value: string) => provenanceProblems({ provenance: synthetic.provenance as Provenance, value } as { provenance: Provenance });
  expect(withField("eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4eXoifQ.c2lnbmF0dXJl")).toEqual(["a credential"]);
  expect(withField(`ghp_${"aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5"}`)).toEqual(["a credential"]);
  expect(withField("https://api.xero.com/x?where=EmailAddress%3D%22jane%40example.com%22")).toEqual(["an email address"]);
  for (const id of ["txn_1Q0abcdEFGH12345", "py_1Q0abcdEFGH12345", "seti_1Q0abcdEFGH12345"]) expect(withField(id)).toEqual(["a Stripe object id; replace it with a local alias"]);
});

/**
 * What is wrong with the Stripe fee and payout poster's release constant (#4997 PR 2b); empty when it may stand.
 * `null` keeps posting locked and needs nothing. A value releases posting for every club, so the recorded capture it
 * names has to be the committed one: same review, same day.
 */
function releaseProblems(capture: StripeXeroSandboxCapture | null, recorded: Provenance | null): string[] {
  if (capture === null) return [];
  if (recorded?.kind !== "recorded-sandbox") return ["posting is released but no recorded sandbox capture is committed"];
  const problems: string[] = [];
  if (capture.reviewedIn !== recorded.reviewedIn) problems.push("reviewedIn differs from the recorded capture's");
  if (capture.capturedOn !== recorded.capturedOn) problems.push("capturedOn differs from the recorded capture's");
  return problems;
}

it("Stripe fee and payout posting is released only by the committed sandbox capture it names", () => {
  expect(releaseProblems(STRIPE_XERO_SANDBOX_CAPTURE, fixtures === synthetic ? null : provenance)).toEqual([]);
  const recorded: Provenance = { kind: "recorded-sandbox", capturedOn: "2026-06-30", apiVersions: { xero: "2.0", stripe: "2026-05-28.basil" }, reviewedIn: "#4908" };
  const capture = { reviewedIn: "#4908", capturedOn: "2026-06-30" };
  expect(releaseProblems(null, null)).toEqual([]);
  expect(releaseProblems(null, recorded)).toEqual([]);
  expect(releaseProblems(capture, recorded)).toEqual([]);
  expect(releaseProblems(capture, null)).toEqual(["posting is released but no recorded sandbox capture is committed"]);
  expect(releaseProblems(capture, synthetic.provenance as Provenance)).toEqual(["posting is released but no recorded sandbox capture is committed"]);
  expect(releaseProblems({ ...capture, reviewedIn: "#4997" }, recorded)).toEqual(["reviewedIn differs from the recorded capture's"]);
  expect(releaseProblems({ ...capture, capturedOn: "2026-07-01" }, recorded)).toEqual(["capturedOn differs from the recorded capture's"]);
});

/**
 * The SDK fields a balance-transaction or payout fixture may pin (#5069). Each list is checked against the stripe-node
 * types by the compiler, so a fixture naming a field Stripe's object does not have fails here, and a renamed type value
 * fails the typecheck.
 */
const BALANCE_TRANSACTION_FIELDS = ["id", "type", "reporting_category", "amount", "fee", "net", "currency", "fee_details", "source"] as const satisfies readonly (keyof Stripe.BalanceTransaction)[];
const FEE_DETAIL_FIELDS = ["type", "amount", "currency", "description", "application"] as const satisfies readonly (keyof Stripe.BalanceTransaction.FeeDetail)[];
const PAYOUT_FIELDS = ["id", "amount", "currency", "status", "automatic", "failure_balance_transaction", "reconciliation_status"] as const satisfies readonly (keyof Stripe.Payout)[];
const BALANCE_TRANSACTION_TYPES = ["charge", "refund", "payout", "payout_failure", "stripe_fee", "adjustment"] as const satisfies readonly Stripe.BalanceTransaction.Type[];
const PAYOUT_STATUSES = ["paid", "failed", "pending"] as const satisfies readonly Stripe.Payout["status"][];
const PAYOUT_RECONCILIATION = ["completed", "not_applicable"] as const satisfies readonly Stripe.Payout.ReconciliationStatus[];

/** The HTTP reply a xero-node rejection carries: it rejects with that reply as JSON text. */
const rejection = (promise: Promise<unknown>) =>
  promise.then(() => { throw new Error("expected Xero to refuse"); }, (error: string) => (JSON.parse(error) as { response: unknown }).response);

/** Fixed expectations are authored separately in JSON; never regenerate from the fake. */
describe(`provider fixture contracts (kind: ${provenance.kind}${provenance.capturedOn ? `, captured ${provenance.capturedOn}` : "; sandbox conformance unverified"})`, () => {
  it.each(["invoice", "credit note"] as const)("refuses an unknown %s line tax before writing, then accepts a corrected same-key retry", async (kind) => {
    const xero = new XeroFake();
    const session = xeroTransport(xero);
    const api = session.xero.accountingApi;
    const contactID = xero.createContact("contact", "member-a").contactID;
    const before = xero.snapshot();
    const create = async (taxType: string, description = "Original line", taxAmount = 10.44) => {
      const input = {
        contact: { contactID }, reference: description, lineAmountTypes: LineAmountTypes.Inclusive,
        lineItems: [{ description, quantity: 1, unitAmount: 80, taxType, taxAmount }],
      };
      if (kind === "invoice") {
        return (await api.createInvoices(session.tenantId, { invoices: [{ ...input,
          type: Invoice.TypeEnum.ACCREC, status: Invoice.StatusEnum.AUTHORISED,
        }] }, undefined, undefined, "document-key")).body.invoices![0]!;
      }
      return (await api.createCreditNotes(session.tenantId, { creditNotes: [{ ...input,
        type: CreditNote.TypeEnum.ACCRECCREDIT, status: CreditNote.StatusEnum.AUTHORISED,
      }] }, undefined, undefined, "document-key")).body.creditNotes![0]!;
    };
    const read = async () => kind === "invoice"
      ? (await api.getInvoice(session.tenantId, "invoice-1")).body.invoices
      : (await api.getCreditNote(session.tenantId, "credit-1")).body.creditNotes;

    expect(await rejection(create("OUTPUT9"))).toMatchObject({
      statusCode: 400,
      body: { ErrorNumber: 10, Type: "ValidationException", Elements: [{ ValidationErrors: [{
        Message: "TaxType code 'OUTPUT9' does not exist or cannot be used for this type of transaction",
      }] }] },
    });
    expect(xero.snapshot()).toEqual(before);
    expect(await read()).toEqual([]);

    const created = await create("OUTPUT2");
    expect(created).toMatchObject({ reference: "Original line", total: 80,
      lineItems: [{ description: "Original line", taxType: "OUTPUT2", taxAmount: 10.44 }],
    });
    const after = xero.snapshot();
    expect(after.invoices).toHaveLength(kind === "invoice" ? 1 : 0);
    expect(after.creditNotes).toHaveLength(kind === "credit note" ? 1 : 0);
    expect(await read()).toEqual([created]);
    // Tax and descriptive fields can change on a valid replay; the first document stays authoritative.
    session.recalculateTaxNext();
    expect(await create("OUTPUT2", "Replay line", 10.45)).toEqual(created);
    expect(xero.snapshot()).toEqual(after);
    expect(await read()).toEqual([created]);
  });

  it("pins Xero partial payment, allocation refusal, allocation removal, void and payment deletion", () => {
    const xero = new XeroFake();
    const c = xero.createContact("contact", "member-a");
    const i = xero.createInvoice("invoice", c.contactID, 8000);
    const payment = xero.payInvoice("payment", i.invoiceID, 5000);
    expect(invoiceWire(xero).Invoices[0]).toEqual(fixtures.xero.partPaid);
    expect(invoiceWireDueCents(xero)).toEqual([3000]);
    const n = xero.createCreditNote("credit", c.contactID, 3000);
    const a = xero.allocate("allocation", n.creditNoteID, i.invoiceID, 3000);
    expect(invoiceWire(xero).Invoices[0]).toEqual(fixtures.xero.allocated);
    const other = xero.createCreditNote("other-credit", c.contactID, 1000);
    expect(() => xero.allocate("paid-allocation", other.creditNoteID, i.invoiceID, 1000)).toThrow(expect.objectContaining({ response: fixtures.xero.paidAllocationError }));
    xero.removeAllocation(a.allocationID);
    xero.voidCreditNote(n.creditNoteID);
    expect(xero.snapshot().creditNotes[0]).toEqual(fixtures.xero.voidedCredit);
    xero.deletePayment(payment.paymentID);
    expect(xero.snapshot().payments[0]).toEqual(fixtures.xero.deletedPayment);
    expect(invoiceWireDueCents(xero)).toEqual([8000]);
  });

  it("pins Xero Spend Money, a bank transfer, the locked-period refusal and the re-used-key answer (#4997)", async () => {
    const xero = new XeroFake();
    const session = xeroTransport(xero);
    const api = session.xero.accountingApi;
    const contactID = xero.createContact("contact", "Stripe").contactID;
    const spend = (date: string): BankTransaction => ({
      type: BankTransaction.TypeEnum.SPEND, contact: { contactID }, bankAccount: { code: "606" }, date, reference: "txn-alias-1 2026-11-03",
      lineAmountTypes: LineAmountTypes.Inclusive, status: BankTransaction.StatusEnum.AUTHORISED,
      lineItems: [{ description: "Stripe fee", quantity: 1, unitAmount: 3.2, accountCode: "404", taxType: "INPUT2", taxAmount: 0.42 }],
    });
    const created = (await api.createBankTransactions(session.tenantId, { bankTransactions: [spend("2026-11-03")] }, undefined, undefined, "fee-key")).body.bankTransactions![0]!;
    const wire = ObjectSerializer.serialize(created, "BankTransaction") as Record<string, unknown> & { LineItems: unknown[] };
    expect(wire).toMatchObject(fixtures.xero.spendMoney);
    expect(wire.LineItems[0]).toMatchObject(fixtures.xero.spendMoneyLine);
    // The same key with another date is Xero's mismatch, never a second or re-dated document.
    expect(await rejection(api.createBankTransactions(session.tenantId, { bankTransactions: [spend("2026-11-04")] }, undefined, undefined, "fee-key")))
      .toMatchObject(fixtures.xero.reusedKeyError);
    const transfer = (await api.createBankTransfer(session.tenantId, { bankTransfers: [{
      fromBankAccount: { code: "606" }, toBankAccount: { code: "090" }, amount: 1180, date: "2026-11-05", reference: "payout-alias-1 2026-11-05",
    }] }, "payout-key")).body.bankTransfers![0]!;
    expect(ObjectSerializer.serialize(transfer, "BankTransfer")).toMatchObject(fixtures.xero.bankTransfer);
    xero.setLockDate("2026-10-31");
    expect(await rejection(api.createBankTransfer(session.tenantId, { bankTransfers: [{
      fromBankAccount: { code: "606" }, toBankAccount: { code: "090" }, amount: 640, date: "2026-10-30", reference: "payout-alias-2 2026-10-30",
    }] }, "held-key"))).toMatchObject(fixtures.xero.lockedPeriodError);
    expect(xero.snapshot().bankTransfers).toHaveLength(1);
  });

  it("pins Stripe partial capture, pending/success/failed-later refund and dashboard refund", () => {
    const stripe = new StripeFake();
    const i = stripe.createIntent("intent", "member-a", 8000);
    expect(i).toMatchObject(fixtures.stripe.authorised);
    expect(stripe.capture("capture", i.id, 5000)).toMatchObject(fixtures.stripe.captured);
    const r = stripe.refund("refund", i.id, 2000, "pending");
    expect(r).toMatchObject(fixtures.stripe.pending);
    stripe.succeedRefund(r.id);
    expect(stripe.snapshot().refunds[0]).toMatchObject(fixtures.stripe.succeeded);
    stripe.failRefund(r.id);
    expect(stripe.snapshot().refunds[0]).toMatchObject(fixtures.stripe.failedLater);
    expect(stripe.dashboardRefund(i.id, 5000)).toMatchObject(fixtures.stripe.dashboard);
    expect(() => stripe.refund("over-refund", i.id, 1)).toThrow(expect.objectContaining(fixtures.stripe.overRefundError));
    expect(stripe.snapshot().events.map(e => e.type)).toEqual(fixtures.stripe.eventTypes);
    expect(stripe.snapshot().events.at(-1)?.data.object).toMatchObject(fixtures.stripe.refundedCharge);
    // Webhook payloads are point-in-time copies, not references to mutable state.
    expect(stripe.snapshot().events[1].data.object).toMatchObject(fixtures.stripe.pending);
  });

  it("pins Stripe balance transactions and payouts to the SDK's own fields (#5069)", () => {
    const balance = Object.values(fixtures.stripe.balanceTransactions);
    for (const txn of balance) {
      expect(Object.keys(txn).filter((field) => !(BALANCE_TRANSACTION_FIELDS as readonly string[]).includes(field))).toEqual([]);
      expect(BALANCE_TRANSACTION_TYPES).toContain(txn.type);
      for (const detail of txn.fee_details) expect(Object.keys(detail).filter((field) => !(FEE_DETAIL_FIELDS as readonly string[]).includes(field))).toEqual([]);
      // Stripe's own arithmetic, which the evidence mapping refuses a row for breaking.
      expect(txn.amount - txn.fee).toBe(txn.net);
      expect(txn.fee_details.reduce((sum, detail) => sum + detail.amount, 0)).toBe(txn.fee);
    }
    expect(new Set(balance.map((txn) => txn.type))).toEqual(new Set(BALANCE_TRANSACTION_TYPES));
    for (const payout of Object.values(fixtures.stripe.payouts)) {
      expect(Object.keys(payout).filter((field) => !(PAYOUT_FIELDS as readonly string[]).includes(field))).toEqual([]);
      expect(PAYOUT_STATUSES).toContain(payout.status);
      expect(PAYOUT_RECONCILIATION).toContain(payout.reconciliation_status);
    }
  });

  it("pins Stripe's fee, refund, payout, payout failure, Stripe fee, adjustment and dispute movements", () => {
    const stripe = new StripeFake();
    const i = stripe.createIntent("intent", "member-a", 8000);
    stripe.capture("capture", i.id, 5000);
    stripe.refund("refund", i.id, 2000, "pending");
    const paid = stripe.payout("payout", { automatic: true });
    stripe.settlePayout(paid.id, "in_transit");
    stripe.settlePayout(paid.id, "paid");
    expect(stripe.snapshot().payouts[0]).toMatchObject(fixtures.stripe.payouts.paid);
    expect(stripe.stripeFee(500)).toMatchObject(fixtures.stripe.balanceTransactions.stripeFee);
    expect(stripe.adjustment(-300)).toMatchObject(fixtures.stripe.balanceTransactions.adjustment);
    expect(stripe.dispute(i.id, 1000)).toMatchObject(fixtures.stripe.balanceTransactions.dispute);
    expect(stripe.failPayout(paid.id)).toMatchObject(fixtures.stripe.balanceTransactions.payoutFailure);
    expect(stripe.snapshot().payouts[0]).toMatchObject(fixtures.stripe.payouts.failed);
    expect(stripe.payout("manual", { automatic: false, amount: 1000 })).toMatchObject(fixtures.stripe.payouts.manual);
    const [charge, refund, payout] = stripe.snapshot().balanceTransactions;
    expect(charge).toMatchObject(fixtures.stripe.balanceTransactions.charge);
    expect(refund).toMatchObject(fixtures.stripe.balanceTransactions.refund);
    expect(payout).toMatchObject(fixtures.stripe.balanceTransactions.payout);
    // The automatic payout carried the capture net of its fee, less the refund.
    expect(paid.amount).toBe(fixtures.stripe.balanceTransactions.charge.net + fixtures.stripe.balanceTransactions.refund.net);
  });
});
