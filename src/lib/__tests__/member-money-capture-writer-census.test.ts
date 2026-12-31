import ts from "typescript";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { captureWriterSites } from "./support/capture-writer-scan";
import { productionSourceFiles } from "./support/prisma-delegate-read-scan";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

// Every mutation is classified, including non-capturing ones: a computed data/status value cannot evade the inventory.
const REVIEWED: Record<string, string> = {
  "prisma/demo-seed-writers.ts|createDemoPrimaryPayment|create|payment.status|1": "synthetic demo and load seed only (#4940): the demo seed and load volume seeder share it",
  "prisma/demo-seed.ts|cleanup|deleteMany|dynamic-or-no-status|1": "synthetic demo teardown only",
  "prisma/demo-seed.ts|main|createMany|\"PENDING\",\"SUCCEEDED\"|1": "synthetic demo seed only",
  "prisma/demo-seed.ts|main|create|\"SUCCEEDED\"|2": "synthetic demo seed only",
  "prisma/demo-seed.ts|seedNadiaPaidCardBooking|create|\"SUCCEEDED\"|1": "synthetic demo seed only",
  "src/app/api/payments/switch-to-internet-banking/route.ts|POST|recordInternetBankingPaymentTransaction|PaymentStatus.PENDING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/additional-ask-reduction.ts|retireUnpaidAskChainUnderLocks|updateMany|PaymentStatus.FAILED,computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/additional-intent-currency.ts|reissueAdditionalIntentInClubCurrency|upsertPaymentIntentTransaction|PaymentStatus.PENDING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/additional-payment-withdraw.ts|withdrawAdditionalPaymentAsk|updateMany|PaymentStatus.FAILED,computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/ask-door-recovery-mint.ts|mintFoldedIncrease|upsertPaymentIntentTransaction|PaymentStatus.PENDING|1": "unpaid ask row written while the door completes a folded increase's recovery; cannot introduce captured cash",
  "src/lib/ask-door-recovery-mint.ts|mintReissue|upsertPaymentIntentTransaction|PaymentStatus.PENDING|1": "unpaid ask row written while the door completes a re-issued ask's recovery; cannot introduce captured cash",
  "src/lib/booking-create.ts|createConfirmedBooking|recordInternetBankingPaymentTransaction|PaymentStatus.PENDING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/booking-modification-settlement.ts|mintModificationAdditionalAsk|upsertPaymentIntentTransaction|PaymentStatus.PENDING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/card-intent-attach.ts|attachMintedCardIntent|upsertPaymentIntentTransaction|PaymentStatus.PROCESSING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/credit-release-ask-close.ts|closeCreditReleaseAsksPaidInXero|recordInternetBankingPaymentTransaction|PaymentStatus.SUCCEEDED|1": "W8: paid bank receipt hook collecting only the row it wrote; unpaid card row retired",
  "src/lib/credit-release-ask-close.ts|closeCreditReleaseAsksPaidInXero|updateMany|PaymentStatus.FAILED,computed|1": "W8: paid bank receipt hook; unpaid card row retired",
  "src/lib/credit-release-ask-close.ts|recordReleasePaidInXeroCash|recordInternetBankingPaymentTransaction|PaymentStatus.SUCCEEDED|1": "W8: paid bank receipt hook collecting only the row it wrote",
  "src/lib/credit-release-ask.ts|processCreditReleaseAskOperation|upsertPaymentIntentTransaction|PaymentStatus.PENDING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/deposit-settle.ts|raiseDepositBalanceRequest|create|PaymentStatus.PENDING|1": "#5008: a deposit's balance request (R25), PENDING with no instrument; cannot introduce captured cash",
  "src/lib/internet-banking-part-payment-at-cancel.ts|recordPartPaymentInClaim|recordInternetBankingPaymentTransaction|PaymentStatus.SUCCEEDED|1": "W7: recognised part receipt posted after legacy convergence",
  "src/lib/internet-banking-part-payment-at-cancel.ts|recordPartPaymentInClaim|update|PaymentStatus.SUCCEEDED|1": "W7: recognised part receipt posted after legacy convergence",
  "src/lib/late-cash-never-arrived.ts|putNeverArrivedReceiptBack|update|PaymentStatus.SUCCEEDED|1": "ALP-1136: a reopen gives a late transfer's receipt its cents back, for a debt that is owed again; its own recount posts the row and never collects it",
  "src/lib/late-cash-never-arrived.ts|takeNeverArrivedReceiptOut|update|PaymentStatus.SUCCEEDED|1": "ALP-1136: a close as never arrived sets the late transfer's receipt to 0; its own recount posts the row down; cannot introduce captured cash",
  "src/lib/organiser-extra-receipt.ts|receipt|create|\"SUCCEEDED\"|1": "M6a: postOrganiserExtraReceipts posts the new cash",
  "src/lib/organiser-extra-receipt.ts|syncOrganiserExtraInvoiceCash|create|computed|1": "M6a: postOrganiserExtraReceipts posts replacement cash",
  "src/lib/organiser-extra-receipt.ts|syncOrganiserExtraInvoiceCash|update|\"FAILED\"|1": "M6a: postOrganiserExtraReceipts reverses the failed row",
  "src/lib/payment-intent-ledger-row-write.ts|updateOurs|updateMany|computed|2": "generic intent writer: captures arrive through the classified W1/W4 upsert calls",
  "src/lib/paid-booking-confirmation-owed.ts|clearPaidConfirmationWithheld|updateMany|dynamic-or-no-status|1": "#5470: clears an officer's notify choice only (hand-over to the member, or a later officer's notify); never changes status or amount",
  "src/lib/paid-booking-confirmation-owed.ts|recordPaidConfirmationChoice|update|dynamic-or-no-status|1": "#5470: stamps an officer's notify choice on a fresh attempt only; never changes status or amount",
  "src/lib/payment-intent-ledger-row-write.ts|writePaymentIntentTransaction|createMany|dynamic-or-no-status|1": "generic intent writer: capturing callers W1/W4 are classified separately",
  "src/lib/payment-reconciliation.ts|reverseManualBookingPayment|updateMany|PaymentStatus.FAILED|1": "R08: exact reversal hook after settlement convergence; other writes retire unpaid asks",
  "src/lib/payment-reconciliation.ts|reverseManualBookingPayment|updateMany|PaymentStatus.FAILED,PaymentStatus.SUCCEEDED|2": "R08: exact reversal hook after settlement convergence; other writes retire unpaid asks",
  "src/lib/payment-reconciliation.ts|settleBookingPaymentInTransaction|create|PaymentStatus.SUCCEEDED|2": "W1: receipt hook after settleBookingPaymentInTransaction; the officer settle names the rows it wrote, the only ones it collects",
  "src/lib/payment-reconciliation.ts|settleBookingPaymentInTransaction|updateMany|PaymentStatus.SUCCEEDED|2": "W1: receipt hook after settleBookingPaymentInTransaction; the officer settle names the rows it wrote, the only ones it collects",
  "src/lib/payment-reconciliation.ts|settleBookingPaymentInTransaction|upsertPaymentIntentTransaction|PaymentStatus.SUCCEEDED|1": "W1: receipt hook in settleBookingPaymentInTransaction, after every outcome and R01",
  "src/lib/payment-recovery.ts|markSupersededTransactionFailed|updateMany|PaymentStatus.FAILED,computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/payment-recovery.ts|markSupersededTransactionSucceeded|updateMany|PaymentStatus.SUCCEEDED,computed|1": "W6: status-guarded flip under the Payment row; held receipt only when the flip wins",
  "src/lib/payment-recovery.ts|processCreateAdditionalPaymentIntentOperation|upsertPaymentIntentTransaction|PaymentStatus.PENDING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/payment-transactions.ts|seedUnevidencedCardCapture|create|dynamic-or-no-status|1": "#5290: the one writer of the intentless row for card money Stripe has no record of (an edit hand-back's raise, or the allocator at the close of a task with no row, raised before this release or a cancellation's part to check, and for an edit taken as account credit), always with a journal; its receipt hook in the same transaction collects it",
  "src/lib/payment-transactions.ts|compareAndSetRefundedAmount|updateMany|computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/payment-transactions.ts|ensurePaymentTransactionsBackfilled|createMany|dynamic-or-no-status|1": "legacy compatibility: materialises existing captured mirrors; the hook catches up every receipt on its payment",
  "src/lib/payment-transactions.ts|markPaymentIntentTransactionFailed|updateMany|PaymentStatus.FAILED,computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/payment-transactions.ts|markPaymentIntentTransactionSucceeded|update|PaymentStatus.SUCCEEDED|1": "W3: receipt hook in the same Payment-row transaction, collect decided there from the booking's status",
  "src/lib/payment-transactions.ts|recordInternetBankingPaymentTransaction|create|dynamic-or-no-status|1": "generic bank writer: capturing callers are W7/W8; new callers must be classified here",
  "src/lib/payment-transactions.ts|writeRaisedAdditionalRequestAmount|updateMany|computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-attempt.ts|beginSavedCardChargeAttempt|create|PaymentStatus.PENDING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-attempt.ts|beginSavedCardChargeAttempt|updateMany|PaymentStatus.FAILED,computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-attempt.ts|beginSavedCardChargeAttempt|update|dynamic-or-no-status|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-failure.ts|retireUnusableSavedCard|updateMany|dynamic-or-no-status|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-request.ts|failSavedCardChargeAttempt|updateMany|PaymentStatus.FAILED,computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-request.ts|reviveSupersededAttemptRow|updateMany|PaymentStatus.FAILED,PaymentStatus.PROCESSING|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-settle.ts|keepExistingRow|deleteMany|dynamic-or-no-status|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-settle.ts|keepExistingRow|updateMany|answer.ledgerStatus,computed|1": "unpaid/failed request bookkeeping only; cannot introduce captured cash",
  "src/lib/saved-card-charge-settle.ts|settleSavedCardChargeAttemptUnderLock|updateMany|computed,ledgerStatus|1": "W2: outer settleSavedCardChargeAttempt posts newly captured money deferred to the settlement",
  "src/lib/stripe-webhook-service.ts|handleCancelledBookingPaymentSucceeded|upsertPaymentIntentTransaction|PaymentStatus.SUCCEEDED|1": "W4: held receipt in the new Payment-row transaction",
  "src/lib/xero-booking-invoices.ts|createXeroInvoiceForBooking|updateMany|dynamic-or-no-status|1": "invoice identifiers only; never changes status or amount",
  "src/lib/xero-inbound/invoice-paid-effects.ts|syncInternetBankingPaymentsForPaidInvoice|create|PaymentStatus.SUCCEEDED|1": "R07: posts on normal completion only; collects just the rows this delivery received, and only when it paid",
  "src/lib/xero-inbound/invoice-paid-effects.ts|syncInternetBankingPaymentsForPaidInvoice|updateMany|PaymentStatus.SUCCEEDED,computed|1": "R07: posts on normal completion only; collects just the rows this delivery received, and only when it paid",
  "src/lib/xero-inbound/invoice-paid-effects.ts|syncInternetBankingPaymentsForPaidInvoice|updateMany|dynamic-or-no-status|1": "R07: posts on normal completion only; collects just the rows this delivery received, and only when it paid",
  "src/lib/xero-inbound/later-cash-hand-back.ts|oweLaterCashAfterCancel|create|PaymentStatus.SUCCEEDED|1": "R07: a later transfer's receipt on a cancelled booking (ALP-1117); the settle that calls it posts the row through its own receipt hook and never collects it",
};

describe("M4b capture-writer census", () => {
  it("classifies every production transaction mutation and every generic receipt/upsert caller", () => {
    const found = productionSourceFiles(process.cwd()).flatMap((file) => captureWriterSites(file, readFileSync(file, "utf8")));
    const counts = new Map<string, number>();
    for (const site of found) counts.set(site, (counts.get(site) ?? 0) + 1);
    expect([...counts].map(([site, n]) => `${site}|${n}`).sort()).toEqual(Object.keys(REVIEWED).sort());
    for (const reason of Object.values(REVIEWED)) expect(reason.length).toBeGreaterThan(20);
  }, CENSUS_TIMEOUT_MS);
  it("discovers direct, bracket, alias, computed-data and nested writers, and a new generic capture caller", () => {
    for (const write of [
      'tx.paymentTransaction.create({ data: { status: "SUCCEEDED" } })',
      'tx["paymentTransaction"].update({ data })',
      'const rows = tx.paymentTransaction; rows.updateMany({ data: unknown })',
      'const { paymentTransaction: rows } = tx; rows.create({ data })',
      'const key = "paymentTransaction"; tx[key].upsert({ create, update })',
      'tx.payment.update({ data: { transactions: { create: captured } } })',
      'upsertPaymentIntentTransaction({ status: answer })',
      'recordInternetBankingPaymentTransaction({ status: "SUCCEEDED" })',
      'tx.$executeRaw`UPDATE "PaymentTransaction" SET status = ${captured}`',
    ]) expect(captureWriterSites("new.ts", write), write).toHaveLength(1);
    expect(captureWriterSites("new.ts", 'tx.paymentTransaction.create({ data: { status: "PENDING" } })'))
      .not.toEqual(captureWriterSites("new.ts", 'tx.paymentTransaction.create({ data: { status: "SUCCEEDED" } })'));
    expect(captureWriterSites("new.ts", 'tx.paymentTransaction.findMany({ where: { status: "SUCCEEDED" } })')).toEqual([]);
  });
  it("keeps a receipt hook at every capturing chokepoint", () => {
    const sites: Record<string, string[]> = {
      "payment-reconciliation.ts": ["settleAndPostBookingReceipts", "reverseManualBookingPayment"],
      "saved-card-charge-settle.ts": ["settleSavedCardChargeAttempt"],
      "payment-recovery.ts": ["markSupersededTransactionSucceeded"],
      "payment-transactions.ts": ["markPaymentIntentTransactionSucceeded", "seedUnevidencedCardCapture", "applyLocalRefundAllocation"],
      "stripe-webhook-service.ts": ["handleCancelledBookingPaymentSucceeded"],
      "internet-banking-part-payment-at-cancel.ts": ["recordPartPaymentInClaim"],
      "credit-release-ask-close.ts": ["closeCreditReleaseAsksPaidInXero", "recordReleasePaidInXeroCash"],
      "late-cash-never-arrived.ts": ["recount"],
      "xero-inbound/invoice-paid-effects.ts": ["syncInternetBankingPaymentsForPaidInvoice"],
    };
    for (const [file, functions] of Object.entries(sites)) {
      const source = ts.createSourceFile(file, readFileSync(`src/lib/${file}`, "utf8"), ts.ScriptTarget.Latest, true);
      for (const fn of functions) {
        const declaration = source.statements.find((n) => ts.isFunctionDeclaration(n) && n.name?.text === fn);
        expect(declaration, `${file}:${fn}`).toBeDefined();
        const calls: ts.Node[] = [];
        const visit = (node: ts.Node) => {
          if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === "postBookingReceipts") calls.push(node);
          ts.forEachChild(node, visit);
        };
        visit(declaration!);
        expect(calls, `${file}:${fn}`).toHaveLength(1);
      }
    }
  });
});
