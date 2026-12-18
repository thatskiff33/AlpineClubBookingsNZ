import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { productionSourceFiles } from "@/lib/__tests__/support/static-import-graph";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * ALP-941 (`INV-SSOT`). "Was a payment taken for this booking?" has one answer,
 * `bookingPaymentTaken` (`src/lib/payment-net-collected.ts`). The booking page's
 * headline, its Transaction History and its Cancellation Outcome, and the
 * payment-link page, are all handed that answer; none works it out again. The
 * reported booking read three ways on one page because the headline looked for
 * a payment event, the outcome looked at the payment, and the timeline looked
 * at the payment's status alone.
 *
 * A limit, on purpose: this scan sees a surface that reads the payment's
 * capture status or calls a capture predicate. It cannot see one that answers
 * from a booking event instead ("no payment event, so no payment"), which is
 * how the headline went wrong. The behaviour tests hold that:
 * `booking-narrative.test.ts` for each sentence, and the page-level
 * `booking-cancelled-payment-on-record.test.tsx` for the headline, outcome,
 * badge and timeline against each other.
 *
 * This reads source from disk, so `test:related` cannot select it: run it with
 * `pnpm run test:named`.
 */
type SourceFile = { readonly file: string; readonly source: string };

/** The predicates `bookingPaymentTaken` is built from, and the capture-evidence helpers under them. */
const CAPTURE_PREDICATE_CALL =
  /\b(?:hasCapturedPayment|isCapturedPaymentStatus|netCollectedPaymentTookMoney|paymentShowsCaptureEvidence|stripeRefundMirrorShowsCapture|organiserInternetBankingMirrorCaptured)\s*\(/g;
/**
 * A hand-written "was it captured?": the payment's status compared with one of
 * the three captured statuses, the `PaymentStatus` enum, or the captured list.
 * `payment.status === "FAILED"`, an additional payment's own status, a booking
 * event's type and a refund request's status are different questions.
 */
const CAPTURED_STATUS = String.raw`["'\x60](?:SUCCEEDED|PARTIALLY_REFUNDED|REFUNDED)["'\x60]`;
const PAYMENT_STATUS = String.raw`(?:\bpayment[?!]?\.status|\bpaymentStatus)\b`;
const CAPTURED_STATUS_READ = new RegExp(
  [
    String.raw`${PAYMENT_STATUS}\s*[!=]==?\s*${CAPTURED_STATUS}`,
    String.raw`${CAPTURED_STATUS}\s*[!=]==?\s*[\w$.?!]*${PAYMENT_STATUS}`,
    // ["SUCCEEDED", "REFUNDED"].includes(payment.status)
    String.raw`${CAPTURED_STATUS}[^;\n]*\.includes\(\s*[\w$.?!]*${PAYMENT_STATUS}`,
    String.raw`\bPaymentStatus\.`,
    String.raw`\bCAPTURED_PAYMENT_STATUS_LIST\b`,
  ].join("|"),
);

/** The surfaces that say whether a payment was taken. They are told; they never ask. */
const TOLD_NOT_ASKING = (file: string) =>
  PAGE_RULE_CALLERS.includes(file) ||
  file === "src/lib/payment-link.ts" ||
  /^src\/lib\/booking-narrative[\w-]*\.ts$/.test(file) ||
  /^src\/lib\/booking-history[\w-]*\.ts$/.test(file) ||
  file === "src/app/(authenticated)/bookings/[id]/_components/booking-cancellation-outcome.tsx" ||
  file === "src/app/(authenticated)/bookings/[id]/_lib/booking-detail-cancellation.ts";

function surfacesWorkingItOutThemselves(files: readonly SourceFile[]): string[] {
  return files
    .filter(({ file }) => TOLD_NOT_ASKING(file))
    .filter(({ source }) => {
      const code = stripComments(source);
      return code.search(CAPTURE_PREDICATE_CALL) !== -1 || CAPTURED_STATUS_READ.test(code);
    })
    .map(({ file }) => file)
    .sort();
}

const RULE_HOME = "src/lib/payment-net-collected.ts";
/** One call each: the booking page's payment card, its history loader, and the payment-link page. */
const PAGE_RULE_CALLERS = [
  "src/app/(authenticated)/bookings/[id]/_lib/booking-detail-history.ts",
  "src/app/(authenticated)/bookings/[id]/_lib/booking-detail-payment.ts",
  "src/lib/payment-link-context.ts",
];
/**
 * One call each, for the status badge (`getPaymentDisplayStatus`, whose
 * `paymentTaken` is required): the finance payments screen's service and the
 * diagnostics finance tool. They are not in the scan above: each also reads
 * the payment's status for its own figures (filters, captured cents), which
 * are different questions.
 */
const BADGE_RULE_CALLERS = [
  "src/lib/admin-payments-service.ts",
  "src/lib/diagnostics/tools/packs/finance-evidence.ts",
];
const RULE_CALLERS = [...PAGE_RULE_CALLERS, ...BADGE_RULE_CALLERS].sort();

function ruleCallers(files: readonly SourceFile[]): string[] {
  return files
    .filter(({ file }) => file !== RULE_HOME)
    .filter(({ source }) => /\bbookingPaymentTaken\s*\(/.test(stripComments(source)))
    .map(({ file }) => file)
    .sort();
}

/** The two pages a member reads this on, and the payment-link page's loaders in `src/lib`. */
const PAGE_TREES = [
  "src/app/(authenticated)/bookings/[id]/",
  "src/app/(public)/pay/[token]/",
  "src/app/api/pay/[token]/",
  "src/lib/payment-link",
];
/**
 * A direct capture-predicate call under those pages that is NOT the "was a
 * payment taken for this booking?" question, with the count measured. A new
 * one fails until it is either routed through `bookingPaymentTaken` or added
 * here with the different question it asks.
 */
const PAGE_TREE_ALLOW_LIST: ReadonlyArray<{ readonly file: string; readonly count: number; readonly reason: string }> = [
  {
    file: "src/app/(authenticated)/bookings/[id]/_lib/booking-detail-editor-data.ts",
    count: 1,
    reason:
      "Credit-choice eligibility in the editor: 'may this booking still choose how much account credit to use?' turns on the payment's status alone, before any money question; it shows nothing about a payment having been taken.",
  },
];

function unexplainedPageTreeCalls(files: readonly SourceFile[]): string[] {
  const counted = files
    .filter(({ file }) => PAGE_TREES.some((tree) => file.startsWith(tree)))
    .map(({ file, source }) => ({ file, count: [...stripComments(source).matchAll(CAPTURE_PREDICATE_CALL)].length }));
  const unexplained = counted
    .filter(({ file, count }) => count > 0 && !PAGE_TREE_ALLOW_LIST.some((allowed) => allowed.file === file))
    .map(({ file }) => file);
  const drifted = PAGE_TREE_ALLOW_LIST
    .filter((allowed) => counted.find(({ file }) => file === allowed.file)?.count !== allowed.count)
    .map((allowed) => `${allowed.file} (allow-list count drifted from ${allowed.count})`);
  return [...unexplained, ...drifted].sort();
}

describe("INV-SSOT: one rule for 'a payment was taken for this booking' (ALP-941)", () => {
  const files = productionSourceFiles().map((file) => ({ file, source: readFileSync(file, "utf8") }));

  it("the narrative, the timeline and the cancellation outcome are told, and never work it out", () => {
    // The scope is real: every surface named above is on disk and was read.
    const scoped = files.filter(({ file }) => TOLD_NOT_ASKING(file)).map(({ file }) => file);
    expect(scoped).toEqual(expect.arrayContaining([
      "src/lib/booking-narrative.ts",
      "src/lib/booking-narrative-cancelled-payment-on-record.ts",
      "src/lib/booking-narrative-cancelled-post-payment.ts",
      "src/lib/booking-history.ts",
      "src/lib/booking-history-payment-fallback.ts",
      "src/app/(authenticated)/bookings/[id]/_components/booking-cancellation-outcome.tsx",
      "src/app/(authenticated)/bookings/[id]/_lib/booking-detail-cancellation.ts",
    ]));
    expect(surfacesWorkingItOutThemselves(files)).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("the rule lives in one module and is asked by exactly five callers", () => {
    const home = files.find(({ file }) => file === RULE_HOME);
    expect(stripComments(home?.source ?? "")).toMatch(/export function bookingPaymentTaken\s*\(/);
    expect(ruleCallers(files)).toEqual(RULE_CALLERS);
  }, CENSUS_TIMEOUT_MS);

  it("no other code on the booking page or the payment-link page asks the capture predicates directly", () => {
    // The scope is real: every tree named above is on disk and was read.
    expect(PAGE_TREES.filter((tree) => !files.some(({ file }) => file.startsWith(tree)))).toEqual([]);
    expect(unexplainedPageTreeCalls(files)).toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("catches a surface that works it out itself, in each shape", () => {
    const mutations: Record<string, string> = {
      "row-predicate": "if (payment && hasCapturedPayment(payment) && !hasPrimaryPaymentSuccess) {}",
      "status-predicate": "const taken = isCapturedPaymentStatus(payment.status);",
      "net-collected-predicate": "const taken = netCollectedPaymentTookMoney({ ...payment, booking });",
      "status-literal": "const taken = payment.status === 'REFUNDED';",
      "optional-status-literal": "const taken = booking.payment?.status !== \"SUCCEEDED\";",
      "yoda-status-literal": "const taken = 'PARTIALLY_REFUNDED' === booking.payment.status;",
      "evidence-helper": "const taken = paymentShowsCaptureEvidence(payment, capturedRows > 0, booking);",
      "status-variable-literal": "const taken = paymentStatus === 'REFUNDED';",
      "status-list-literal": "const taken = [\"SUCCEEDED\", \"REFUNDED\"].includes(payment.status);",
      "enum": "const taken = status === PaymentStatus.SUCCEEDED;",
      "captured-list": "const taken = CAPTURED_PAYMENT_STATUS_LIST.includes(status);",
    };
    const caught = Object.entries(mutations)
      .filter(([, source]) => surfacesWorkingItOutThemselves([{ file: "src/lib/booking-history.ts", source }]).length === 1)
      .map(([name]) => name);
    expect(caught).toEqual(Object.keys(mutations));
    const loaders = [...PAGE_RULE_CALLERS, "src/lib/payment-link.ts"];
    expect(surfacesWorkingItOutThemselves(loaders.map((file) => ({
      file,
      source: `const historyPayment = bookingPaymentTaken(booking); ${mutations["status-literal"]}`,
    })))).toEqual(loaders);
  });

  it("does not read a different question as the capture question", () => {
    const negatives = [
      "if (payment?.status === \"FAILED\" && !hasPrimaryPaymentFailure) {}",
      "if (payment.additionalPaymentStatus === \"SUCCEEDED\") {}",
      "const refunded = events.find((event) => event.type === BookingEventType.REFUNDED);",
      "const tone = refundRequest.status === \"PENDING\" ? \"warning\" : \"default\";",
      "if (paymentTaken) {}",
      // A comment naming the rule's parts is history, not a read.
      "// was: hasCapturedPayment(payment) && payment.status === 'REFUNDED'\nconst ok = true;",
    ];
    expect(surfacesWorkingItOutThemselves(
      negatives.map((source) => ({ file: "src/lib/booking-narrative.ts", source })),
    )).toEqual([]);
    // A file outside the named surfaces is not this census's business.
    expect(surfacesWorkingItOutThemselves([
      { file: "src/lib/booking-delete.ts", source: "hasCapturedPayment(payment)" },
    ])).toEqual([]);
  });

  it("counts callers of the rule, and holds the page allow-list to its measured count", () => {
    expect(ruleCallers([
      { file: RULE_HOME, source: "export function bookingPaymentTaken(booking) {}" },
      { file: "src/lib/a.ts", source: "const taken = bookingPaymentTaken(booking);" },
      { file: "src/lib/b.ts", source: "// bookingPaymentTaken(booking) is asked upstream\nconst paymentTaken = input.paymentTaken;" },
    ])).toEqual(["src/lib/a.ts"]);

    const editor = PAGE_TREE_ALLOW_LIST[0];
    const allowed = { file: editor.file, source: "const eligible = !hasCapturedPayment(booking.payment);" };
    expect(unexplainedPageTreeCalls([allowed])).toEqual([]);
    expect(unexplainedPageTreeCalls([{ ...allowed, source: `${allowed.source}\n${allowed.source}` }])).toEqual([
      `${editor.file} (allow-list count drifted from 1)`,
    ]);
    expect(unexplainedPageTreeCalls([
      allowed,
      { file: "src/app/(public)/pay/[token]/page.tsx", source: "const paid = hasCapturedPayment(booking.payment);" },
      { file: "src/app/(authenticated)/bookings/[id]/_lib/new.ts", source: "netCollectedPaymentTookMoney(row)" },
      { file: "src/lib/payment-link-context.ts", source: "const taken = bookingPaymentTaken(booking) ?? hasCapturedPayment(booking.payment);" },
      { file: "src/app/(authenticated)/bookings/page.tsx", source: "hasCapturedPayment(booking.payment)" },
    ])).toEqual([
      "src/app/(authenticated)/bookings/[id]/_lib/new.ts",
      "src/app/(public)/pay/[token]/page.tsx",
      "src/lib/payment-link-context.ts",
    ]);
  });
});
