import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import { REDACTED_SECRET } from "@/lib/redact-sensitive-json";
import {
  readXeroInvoiceOperationOutcome,
  storedXeroInvoiceSendOutcome,
  type XeroInvoiceOperationOutcome,
  type XeroInvoiceSendOutcome,
} from "@/lib/xero-booking-invoice-outcome";
import { sanitizeForJson } from "@/lib/xero-sync";

import { stripComments } from "./support/strip-comments";

// `xero-sync` is imported for `sanitizeForJson` alone, the real one; nothing here touches the database.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

/**
 * THE WRITERS AND THE READER MUST AGREE ON THE STORED PAYLOAD (#3001, #5420).
 *
 * `createXeroInvoiceForBooking` composes a booking-invoice operation's
 * completion payload, and `readXeroInvoiceOperationOutcome` reads it back for
 * two rules that both matter:
 *
 *  - the money fence in `xero-operation-retry.ts`, which decides whether an
 *    operator's "Retry" may record a payment against that invoice. If a key it
 *    reads stops being written, the fence stops refusing and a bank payment gets
 *    recorded against an invoice the member has not paid;
 *  - the officer-facing warning on the booking (#3001). If a key it reads stops
 *    being written, the warning goes QUIET and a failed invoice looks healthy.
 *
 * Both failure modes are SILENT. Nothing throws, no type breaks, and no existing
 * behavioural test notices. #5420 was a third silent one: every key of the email
 * leg was named `invoiceEmail...`, and the row is STORED through
 * `sanitizeForJson`, which redacts by key name, so every stored row read back as
 * "the invoice email failed". The tests that fed the reader a hand-written
 * payload never saw it. So the cases below send what the writers write through
 * the real `sanitizeForJson` before reading it.
 *
 * The first block reads the writers off disk, so it has no import edge to them
 * and `pnpm run test:related` cannot select it. Like the other censuses in this
 * directory it is CI-caught by design; run it locally with `pnpm run test:named`.
 */

const BOOKING_WRITER = path.join(process.cwd(), "src/lib/xero-booking-invoices.ts");
const GROUP_WRITER = path.join(process.cwd(), "src/lib/xero-group-settlement-invoice-email.ts");
const SUBSCRIPTION_WRITER = path.join(process.cwd(), "src/lib/xero-subscription-invoices.ts");

/** The payment-leg keys the reader depends on, which the booking writer spells itself. */
const PAYMENT_KEYS = ["paymentError", "paymentSkipped"] as const;

/** What a row stores, read back as the database returns it. */
const stored = (payload: Record<string, unknown>) => sanitizeForJson(payload) as Record<string, unknown>;

const NOTHING_SENT: XeroInvoiceSendOutcome = {
  accepted: false,
  response: null,
  error: null,
  failureCause: null,
  skipped: true,
  withheldByNoEmails: false,
  withheldByCreationChoice: false,
  withheldForEnvironment: false,
};

const NO_EMAIL_OUTCOME = {
  invoiceEmailAccepted: false,
  invoiceEmailFailed: false,
  invoiceEmailFailureCause: null,
  invoiceEmailWithheldByNoEmails: false,
  invoiceEmailWithheldByCreationChoice: false,
  invoiceEmailWithheldForEnvironment: false,
} satisfies Partial<XeroInvoiceOperationOutcome>;

describe("the invoice-create completion payload contract", () => {
  // Comments stripped (`INV-SSOT-004`): a commented-out call must not satisfy
  // a check, nor a key named in a block comment trip one.
  const sourceOf = (file: string) => stripComments(readFileSync(file, "utf8"));
  const bookingWriter = sourceOf(BOOKING_WRITER);
  const groupWriter = sourceOf(GROUP_WRITER);
  const subscriptionWriter = sourceOf(SUBSCRIPTION_WRITER);

  it.each(PAYMENT_KEYS)(
    "`%s` is still written by createXeroInvoiceForBooking",
    (key) => {
      // Matched as an object key at the start of a line, so a differently-named
      // local cannot satisfy it.
      expect(bookingWriter).toMatch(new RegExp(`^\\s*${key}(?::|,\\s*$)`, "m"));
    },
  );

  it.each([
    ["booking invoice", bookingWriter, /^\s*\.\.\.storedXeroInvoiceSendOutcome\(\{$/m],
    ["group settlement invoice", groupWriter, /^\s*\.\.\.storedXeroInvoiceSendOutcome\(\{$/m],
    // It records the copy-environment withhold alone, beside keys of its own that nothing reads back.
    ["subscription invoice", subscriptionWriter, /^\s*\.\.\.storedXeroInvoiceSendWithheldForEnvironment\(/m],
  ])("the %s writer stores its email leg through the one builder, whose keys the cases below prove survive storage", (_name, source, builder) => {
    expect(source).toMatch(builder);
    // #5420: the keys every stored row came back "[REDACTED]" under, and which the reader took for a failure.
    expect(source).not.toMatch(/^\s*invoiceEmail(?:Error|FailureCause|Withheld\w+)(?::|,\s*$)/m);
  });
});

describe("the email leg of the completion payload, read back as it is stored (#5420)", () => {
  it("no key the builder writes is redacted by the stored-payload sanitiser", () => {
    const written = storedXeroInvoiceSendOutcome({
      accepted: true,
      response: { accepted: true },
      error: { message: "stopped" },
      failureCause: "PROVIDER",
      skipped: true,
      withheldByNoEmails: true,
      withheldByCreationChoice: true,
      withheldForEnvironment: true,
    });

    // Every value here is one the sanitiser leaves alone by its shape, so a
    // difference can only come from a key it redacts by NAME. The one key set
    // aside is the marker for older releases, pinned in the next case.
    const withoutMarker = (payload: Record<string, unknown>) =>
      Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "invoiceEmailError"));
    const readBack = withoutMarker(stored(written));
    expect(readBack).toEqual(withoutMarker(written));
    expect(Object.values(readBack)).not.toContain(REDACTED_SECRET);
  });

  it("MUTATION: a fault, and only a fault, also stores the key a release before #5420 reads it from, so that release keeps refusing", () => {
    /*
      The other colour of a blue/green cutover, or a rollback, reads these rows
      with the old rule: the email failed where `invoiceEmailError != null`. On
      a row without the key that code reads "no email fault", and its retry
      fence would offer to record a payment against an unpaid Internet Banking
      invoice whose email failed. This release never reads the key back.
    */
    const readByAReleaseBefore5420 = (send: Partial<XeroInvoiceSendOutcome>) =>
      stored(storedXeroInvoiceSendOutcome({ ...NOTHING_SENT, ...send })).invoiceEmailError != null;

    expect(readByAReleaseBefore5420({ error: new Error("Xero 500 on the email"), failureCause: "PROVIDER" })).toBe(true);
    expect(readByAReleaseBefore5420({})).toBe(false);
    expect(readByAReleaseBefore5420({ withheldByNoEmails: true, withheldByCreationChoice: true, withheldForEnvironment: true })).toBe(false);
    expect(readByAReleaseBefore5420({ accepted: true, response: {}, skipped: false })).toBe(false);
  });

  it("a stored payload with no email fault does not read as an email failure, and a stored withhold still reads as one", () => {
    // The issue's own case: a card invoice whose Xero payment failed. Its email
    // leg never ran, and the club's "No emails" switch is recorded beside it.
    const written = {
      invoice: { invoices: [{ invoiceID: "inv-1" }] },
      payment: null,
      paymentError: { message: "Xero 503" },
      paymentSkipped: false,
      paymentSkipReason: null,
      ...storedXeroInvoiceSendOutcome({ ...NOTHING_SENT, withheldByNoEmails: true }),
    };
    const expected = { paymentFailed: true, invoiceEmailFailed: false, invoiceEmailWithheldByNoEmails: true };

    expect(readXeroInvoiceOperationOutcome(written)).toMatchObject(expected);
    expect(readXeroInvoiceOperationOutcome(stored(written))).toMatchObject(expected);
  });

  it.each<[string, Partial<XeroInvoiceSendOutcome>, Partial<XeroInvoiceOperationOutcome>]>([
    ["nothing was due (a card invoice)", {}, {}],
    ["Xero accepted the email", { accepted: true, response: {}, skipped: false }, { invoiceEmailAccepted: true }],
    ["the \"No emails\" switch withheld it", { withheldByNoEmails: true }, { invoiceEmailWithheldByNoEmails: true }],
    ["the creation-time choice withheld it", { withheldByCreationChoice: true }, { invoiceEmailWithheldByCreationChoice: true }],
    ["a copy environment withheld it", { withheldForEnvironment: true }, { invoiceEmailWithheldForEnvironment: true }],
    [
      "Xero refused the email",
      { error: new Error("Xero 500 on the email"), failureCause: "PROVIDER", skipped: false },
      { invoiceEmailFailed: true, invoiceEmailFailureCause: "PROVIDER" },
    ],
    [
      "the \"No emails\" switch could not be read",
      { error: new Error("Could not read the switch"), failureCause: "NO_EMAILS_UNREADABLE" },
      { invoiceEmailFailed: true, invoiceEmailFailureCause: "NO_EMAILS_UNREADABLE" },
    ],
    [
      "the installation's role is unconfirmed",
      { error: new Error("Role not confirmed"), failureCause: "ROLE_UNCONFIRMED" },
      { invoiceEmailFailed: true, invoiceEmailFailureCause: "ROLE_UNCONFIRMED" },
    ],
    [
      // The sanitiser blanks a whole string holding an address; the fault must still read as one.
      "the fault's own text is redacted for holding an address",
      { error: "No such contact: member@example.org", failureCause: "PROVIDER" },
      { invoiceEmailFailed: true, invoiceEmailFailureCause: "PROVIDER" },
    ],
  ])("%s: the stored row reads back exactly as it was written", (_name, send, expected) => {
    const written = {
      invoice: { invoices: [{ invoiceID: "inv-1" }] },
      payment: null,
      paymentError: null,
      paymentSkipped: true,
      ...storedXeroInvoiceSendOutcome({ ...NOTHING_SENT, ...send }),
    };
    const outcome = { paymentFailed: false, paymentSkipped: true, ...NO_EMAIL_OUTCOME, ...expected };

    expect(readXeroInvoiceOperationOutcome(written)).toEqual(outcome);
    expect(readXeroInvoiceOperationOutcome(stored(written))).toEqual(outcome);
  });

  it("a group settlement invoice, which records no cause and has no creation-time choice, reads those as not recorded", () => {
    const written = stored({
      invoice: { invoices: [{ invoiceID: "inv-1" }] },
      ...storedXeroInvoiceSendOutcome({ accepted: false, response: null, error: null, withheldByNoEmails: true, withheldForEnvironment: false }),
    });

    expect(readXeroInvoiceOperationOutcome(written)).toEqual({
      paymentFailed: false,
      paymentSkipped: false,
      ...NO_EMAIL_OUTCOME,
      invoiceEmailWithheldByNoEmails: true,
    });
  });
});

/**
 * ROWS STORED BEFORE #5420. Each case is the payload the writer wrote then, sent
 * through the real sanitiser: every `invoiceEmail...` value comes back
 * "[REDACTED]", so what the email leg did is read from the keys that survived.
 */
describe("a completion payload stored before #5420, its email keys redacted", () => {
  const emailLegBefore5420 = (overrides: Record<string, unknown> = {}) => ({
    invoiceEmail: null,
    invoiceEmailError: null,
    invoiceEmailFailureCause: null,
    invoiceEmailSkipped: true,
    invoiceEmailWithheldByNoEmails: false,
    invoiceEmailWithheldByCreationChoice: false,
    invoiceEmailWithheldForEnvironment: false,
    ...overrides,
  });
  const invoice = { invoices: [{ invoiceID: "inv-1" }] };

  it("stores every email key as [REDACTED], a null error included: the fault this file pins", () => {
    const row = stored({ invoice, ...emailLegBefore5420() });

    expect(row.invoiceEmailError).toBe(REDACTED_SECRET);
    expect(row.invoiceEmailWithheldByNoEmails).toBe(REDACTED_SECRET);
  });

  it("a card invoice whose Xero payment failed reads as a payment fault and no email fault, so its repair can close SUCCEEDED", () => {
    const row = stored({ invoice, payment: null, paymentError: new Error("Xero 503"), paymentSkipped: false, ...emailLegBefore5420() });

    expect(readXeroInvoiceOperationOutcome(row)).toMatchObject({ paymentFailed: true, invoiceEmailFailed: false });
  });

  it("a card invoice the repair left PARTIAL before the fix (payment now recorded) reads no email fault, so a Retry is offered and closes it", () => {
    const row = stored({ invoice, payment: { paymentID: "pay-1", amount: 120 }, paymentError: null, paymentSkipped: false, ...emailLegBefore5420() });

    expect(readXeroInvoiceOperationOutcome(row)).toMatchObject({ paymentFailed: false, invoiceEmailFailed: false });
  });

  it.each([
    ["captured", true],
    ["not yet paid", false],
  ])("an Internet Banking invoice (%s) whose email failed still reads as an email fault of unknown cause, so no payment is recorded against it", (_name, paymentSkipped) => {
    const row = stored({
      invoice,
      payment: null,
      paymentError: null,
      paymentSkipped,
      ...emailLegBefore5420({ invoiceEmailError: new Error("Xero 500 on the email"), invoiceEmailFailureCause: "PROVIDER", invoiceEmailSkipped: false }),
    });

    expect(readXeroInvoiceOperationOutcome(row)).toMatchObject({
      paymentFailed: false,
      paymentSkipped,
      invoiceEmailFailed: true,
      invoiceEmailFailureCause: null,
    });
  });

  it("recovers no withheld reason: each reads as not recorded, never as a guess", () => {
    const row = stored({
      invoice,
      payment: null,
      paymentError: null,
      paymentSkipped: true,
      ...emailLegBefore5420({ invoiceEmailWithheldByNoEmails: true, invoiceEmailWithheldByCreationChoice: true, invoiceEmailWithheldForEnvironment: true }),
    });

    expect(readXeroInvoiceOperationOutcome(row)).toMatchObject({
      invoiceEmailAccepted: false,
      invoiceEmailWithheldByNoEmails: false,
      invoiceEmailWithheldByCreationChoice: false,
      invoiceEmailWithheldForEnvironment: false,
    });
  });

  it("a group settlement invoice stored since #4919 still says whether Xero accepted its email", () => {
    const row = (invoiceSendAccepted: boolean) =>
      stored({ invoice, invoiceEmail: null, invoiceSendAccepted, invoiceEmailError: null, invoiceEmailWithheldByNoEmails: !invoiceSendAccepted });

    expect(readXeroInvoiceOperationOutcome(row(true))).toMatchObject({ invoiceEmailAccepted: true });
    expect(readXeroInvoiceOperationOutcome(row(false))).toMatchObject({ invoiceEmailAccepted: false });
  });

  it("a payload that never carried an email key reads no email fault", () => {
    expect(readXeroInvoiceOperationOutcome({ invoice, paymentError: { message: "Xero 503" } })).toMatchObject({
      paymentFailed: true,
      invoiceEmailFailed: false,
    });
  });
});

describe("reading the completion payload", () => {
  it("reports a payload it was never given as absent, not as clean", () => {
    // The distinction the money fence is built on: "no outcome was recorded" is
    // a different answer from "recorded, and everything was fine".
    expect(readXeroInvoiceOperationOutcome(null)).toBeNull();
    expect(readXeroInvoiceOperationOutcome("not an object")).toBeNull();
    expect(readXeroInvoiceOperationOutcome([])).toBeNull();
  });

  it("reads a cause it does not recognise as unknown rather than passing it on", () => {
    /*
      #3001. The cause decides which remedy an officer is given, and one of the
      three — an unreadable "No emails" switch — must NOT be answered with "send
      it from Xero yourself". A stored value from outside the enum is a row this
      code does not understand, so it reads back as `null` and the surface says
      only what it knows.
    */
    expect(
      readXeroInvoiceOperationOutcome({
        invoiceSendError: { message: "stopped" },
        invoiceSendFailureCause: "SOMETHING_ELSE",
      }),
    ).toMatchObject({ invoiceEmailFailed: true, invoiceEmailFailureCause: null });
  });

  it("keeps the three deliberate withholds apart from the one fault", () => {
    // #2258 / #2929 / #3035 are the club's own decisions, or no decision at all.
    // Only the error is a failure, and flattening them is how a support call
    // gets misdiagnosed.
    const withheldEveryDeliberateWay = readXeroInvoiceOperationOutcome(
      stored(storedXeroInvoiceSendOutcome({ ...NOTHING_SENT, withheldByNoEmails: true, withheldByCreationChoice: true, withheldForEnvironment: true })),
    );

    expect(withheldEveryDeliberateWay).toMatchObject({
      invoiceEmailFailed: false,
      invoiceEmailWithheldByNoEmails: true,
      invoiceEmailWithheldByCreationChoice: true,
      invoiceEmailWithheldForEnvironment: true,
    });
  });
});
