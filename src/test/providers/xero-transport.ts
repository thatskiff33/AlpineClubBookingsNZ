import { LineAmountTypes, ObjectSerializer, type LineItem, type XeroClient } from "xero-node";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { invoiceWire } from "./round-trip-harness";
import { strictTestClient } from "./transport-client";
import { XeroFake, XeroNotFoundError, XeroValidationError } from "./xero-fake";

/**
 * An in-memory Xero session over `XeroFake` (#4908). The app reaches it only
 * through `setXeroClientForTests`, so production code runs unchanged: every
 * call still goes through `callXeroApi`, its environment gate and
 * `withXeroRetry`.
 *
 * Bodies are native Xero JSON passed through xero-node's own
 * `ObjectSerializer`, the same deserializer the SDK runs on an HTTP reply.
 * Invoices reuse `invoiceWire` (`INV-SSOT`). Lists page as Xero does: no
 * `page` returns everything, a `page` returns that slice of `pageSize`
 * (default 100). Document totals are worked out here, line by line, not with
 * the app's own totalling helper, so app and fake cannot agree by construction.
 *
 * Line tax (#5208) follows Xero's documented behaviour: "The tax amount is auto
 * calculated as a percentage of the line amount (see below) based on the tax
 * rate. This value can be overriden if the calculated TaxAmount is not correct."
 * A line sent with a `TaxAmount` keeps it; a line sent with a tax type and none
 * gets round-half-up(line × rate / (10000 + rate)) from `XERO_FAKE_TAX_RATES`,
 * worked out here in integers, not with the app's helper; a credit note's
 * lines alike (#5473). `recalculateTaxNext` makes the next create or update
 * ignore sent amounts, as a Xero that did not keep them would. An update may
 * rewrite lines but never the document's total.
 *
 * Contact groups (#5476) are made and deleted by the club in Xero, so the fake
 * does that and the transport only reads them and adds or removes contacts; a
 * deleted group, or removing a contact not in a group, is Xero's 404.
 *
 * Spend Money, Receive Money and bank transfers (#4997) are refused on or
 * before the later of the fake's two lock dates (`XeroFake.setLockDate`,
 * `setEndOfYearLockDate`), and the organisation read reports both, as Xero's
 * `PeriodLockDate` and `EndOfYearLockDate`, so the app's lock-date read sees
 * the lock the fake enforces. The organisation record is otherwise minimal: a
 * name and the NZD base currency. The tax rates (`XERO_FAKE_TAX_RATES`) are
 * listed too, with what each may be used for.
 *
 * Not modelled: currencies, auth, rate limits beyond what `failNext` injects,
 * payment dates and email. Anything absent from the method table throws.
 */
type Api = XeroClient["accountingApi"];
type Args<K extends keyof Api> = Api[K] extends (...args: infer P) => unknown ? P : never;
type Snapshot = ReturnType<XeroFake["snapshot"]>;

/** The fake organisation's tax rates, in basis points, by Xero tax type. */
export const XERO_FAKE_TAX_RATES: Readonly<Record<string, number>> = { OUTPUT2: 1500, INPUT2: 1500, NONE: 0 };
/** What each fake rate may be used for, as Xero's `CanApplyToRevenue` and `CanApplyToExpenses` say (#4997). */
const XERO_FAKE_TAX_RATE_USE: Readonly<Record<string, { name: string; revenue: boolean; expenses: boolean }>> = {
  OUTPUT2: { name: "GST on Income", revenue: true, expenses: false },
  INPUT2: { name: "GST on Expenses", revenue: false, expenses: true },
  NONE: { name: "No GST", revenue: true, expenses: true },
};
/** A calendar date as Xero's JSON writes one: Microsoft's `/Date(ms+0000)/` at UTC midnight. */
const xeroJsonDate = (date: string | null) => (date === null ? undefined : `/Date(${Date.parse(`${date}T00:00:00Z`)}+0000)/`);

/** A non-2xx reply; xero-node rejects with it serialised (`ApiError.generateError`). */
export type XeroHttpFailure = { statusCode: number; headers?: Record<string, string>; body?: unknown };

/** A connection lost with no HTTP reply at all (a reset or timeout): an Error with a socket code and no status. */
export type XeroTransportFailure = { transportError: "ECONNRESET" | "ETIMEDOUT" };

const cents = (amount: unknown) => {
  const value = providerAmountToCents(amount);
  if (value === null) throw new XeroValidationError("Missing or invalid amount");
  return value;
};
// Xero's total of an Inclusive or NoTax document: each line's quantity x unit
// amount, rounded to the cent. Anything that would move the total off that sum
// (Exclusive tax, discounts, a bare lineAmount) is refused rather than ignored.
const linesTotalCents = (document: { lineAmountTypes?: LineAmountTypes; lineItems?: LineItem[] }) => {
  const types = document.lineAmountTypes;
  if (types !== LineAmountTypes.Inclusive && types !== LineAmountTypes.NoTax) {
    throw new Error(`The Xero test transport models Inclusive and NoTax documents only, not ${String(types ?? "the Exclusive default")}`);
  }
  return (document.lineItems ?? []).reduce((sum, line) => {
    if (line.discountRate != null || line.discountAmount != null) throw new Error("The Xero test transport does not model line discounts");
    const unitCents = providerAmountToCents(line.unitAmount);
    if (unitCents === null || line.quantity == null) throw new Error("The Xero test transport models lines with a quantity and unit amount only");
    const lineCents = Math.round(line.quantity * unitCents);
    if (line.lineAmount != null && providerAmountToCents(line.lineAmount) !== lineCents) throw new XeroValidationError("Line amount must equal quantity x unit amount");
    return sum + lineCents;
  }, 0);
};
// The tax Xero holds on each line of a stored (serialised) document: a sent
// TaxAmount kept unless recalculating, else the line's own figure at its rate.
const withLineTax = (document: Record<string, unknown>, recalculate: boolean): Record<string, unknown> => {
  const lines = document.LineItems as Array<Record<string, unknown>> | undefined;
  if (!lines) return document;
  const inclusive = document.LineAmountTypes === LineAmountTypes.Inclusive;
  return { ...document, LineItems: lines.map((line) => {
    if (!inclusive) return { ...line, TaxAmount: 0 };
    if (line.TaxType === undefined) return line;
    const rate = XERO_FAKE_TAX_RATES[String(line.TaxType)];
    if (rate === undefined) throw new XeroValidationError(`TaxType code '${String(line.TaxType)}' does not exist or cannot be used for this type of transaction`);
    if (line.TaxAmount !== undefined && !recalculate) return line;
    const lineCents = Math.round(Number(line.Quantity) * cents(line.UnitAmount));
    // round-half-up(|line| × rate / (10000 + rate)), signed; exact in integers at these magnitudes.
    const divisor = 10_000 + rate;
    const taxCents = Math.sign(lineCents) * Math.floor((2 * Math.abs(lineCents) * rate + divisor) / (2 * divisor));
    return { ...line, TaxAmount: taxCents / 100 };
  }) };
};

/** What a method family needs from the session: its request runner, key minting, one-document guard and tax switch. */
type TransportTools = {
  call: <T>(model: string, build: () => object, operation?: string) => Promise<T>;
  key: (value?: string) => string;
  one: <T>(items: T[] | undefined) => T;
  takeRecalculate: () => boolean;
};

/**
 * Bank transactions and bank transfers: the receive overpayment (#5527), Spend
 * and Receive Money and transfers (#4997), as Xero sends and lists them.
 */
function bankTransactionApi(fake: XeroFake, { call, key, one, takeRecalculate }: TransportTools) {
  const spendReceiveInputs = new Map<string, Record<string, unknown>>();
  // #5527: receive-overpayment bank transactions, as Xero lists them.
  const bankTransactionWire = (t: Snapshot["bankTransactions"][number]) => ({
    BankTransactionID: t.bankTransactionID, OverpaymentID: t.overpaymentID, Type: "RECEIVE-OVERPAYMENT",
    Contact: { ContactID: t.contactID }, BankAccount: { Code: t.bankAccountCode }, Date: t.date, Reference: t.reference,
    Status: t.status, Total: t.totalCents / 100, IsReconciled: t.isReconciled, CurrencyCode: t.currencyCode, LineAmountTypes: "NoTax",
  });
  // #4997: Spend Money and Receive Money, with each line's tax as the create kept it.
  const spendReceiveWire = (t: Snapshot["spendReceiveTransactions"][number]) => {
    const input = spendReceiveInputs.get(t.bankTransactionID) ?? {};
    const lines = (input.LineItems as Array<Record<string, unknown>> | undefined) ?? [];
    const taxCents = lines.reduce((sum, line) => sum + cents(line.TaxAmount ?? 0), 0);
    return {
      ...input, BankTransactionID: t.bankTransactionID, Type: t.type,
      Contact: { ContactID: t.contactID }, BankAccount: { Code: t.bankAccountCode }, Date: t.date, Reference: t.reference,
      Status: t.status, Total: t.totalCents / 100, TotalTax: taxCents / 100, SubTotal: (t.totalCents - taxCents) / 100,
      IsReconciled: t.isReconciled, CurrencyCode: t.currencyCode,
    };
  };
  const bankTransactions = () => [
    ...fake.snapshot().bankTransactions.map(bankTransactionWire),
    ...fake.snapshot().spendReceiveTransactions.map(spendReceiveWire),
  ];
  // #4997: bank transfers as Xero lists them.
  const bankTransferWire = (t: Snapshot["bankTransfers"][number]) => ({
    BankTransferID: t.bankTransferID, FromBankAccount: { Code: t.fromBankAccountCode }, ToBankAccount: { Code: t.toBankAccountCode },
    Amount: t.amountCents / 100, Date: t.date, Reference: t.reference, Status: t.status,
    FromBankTransactionID: t.fromBankTransactionID, ToBankTransactionID: t.toBankTransactionID,
    FromIsReconciled: false, ToIsReconciled: false, CurrencyRate: 1,
  });
  const bankTransfers = () => fake.snapshot().bankTransfers.map(bankTransferWire);
  const referenceWhere = (where?: string) => {
    if (where === undefined) return () => true;
    const reference = /^Reference=="([^"\\]*)"$/.exec(where)?.[1];
    if (reference === undefined) throw new Error(`The Xero test transport does not model the where clause ${where}`);
    return (item: { Reference?: string }) => item.Reference === reference;
  };

  return {
    createBankTransactions: (...[, body, , , idempotencyKey]: Args<"createBankTransactions">) => call("BankTransactions", () => {
      const input = one(body.bankTransactions);
      const type = String(input.type);
      if (type === "SPEND" || type === "RECEIVE") {
        // #4997: Spend Money and Receive Money. The lines are read (and an
        // unknown tax type refused) before anything is written, as Xero does.
        const stored = withLineTax(ObjectSerializer.serialize(input, "BankTransaction"), takeRecalculate());
        const transaction = fake.createSpendReceiveTransaction(key(idempotencyKey), {
          type, contactID: input.contact?.contactID ?? "", bankAccountCode: input.bankAccount?.code ?? "",
          totalCents: linesTotalCents(input), date: String(input.date ?? ""), reference: input.reference ?? "",
          lines: ObjectSerializer.serialize(input.lineItems, "Array<LineItem>"),
        });
        // A replay returns the original document, so only the first request's lines are kept.
        if (!spendReceiveInputs.has(transaction.bankTransactionID)) spendReceiveInputs.set(transaction.bankTransactionID, stored);
        return { BankTransactions: [spendReceiveWire(transaction)] };
      }
      if (type !== "RECEIVE-OVERPAYMENT") throw new Error("Only receive-overpayment, spend and receive bank transactions are modelled");
      const transaction = fake.createReceiveOverpayment(
        key(idempotencyKey), input.contact?.contactID ?? "", input.bankAccount?.code ?? "", linesTotalCents(input), String(input.date ?? ""), input.reference ?? "",
      );
      return { BankTransactions: [bankTransactionWire(transaction)] };
    }, "createBankTransactions"),
    getBankTransactions: (...[, , where]: Args<"getBankTransactions">) =>
      call("BankTransactions", () => ({ BankTransactions: bankTransactions().filter(referenceWhere(where)) })),
    getBankTransaction: (...[, id]: Args<"getBankTransaction">) =>
      call("BankTransactions", () => ({ BankTransactions: bankTransactions().filter(t => t.BankTransactionID === id) })),
    createBankTransfer: (...[, body, idempotencyKey]: Args<"createBankTransfer">) => call("BankTransfers", () => {
      const input = one(body.bankTransfers);
      const transfer = fake.createBankTransfer(key(idempotencyKey), {
        fromBankAccountCode: input.fromBankAccount?.code ?? "", toBankAccountCode: input.toBankAccount?.code ?? "",
        amountCents: cents(input.amount), date: String(input.date ?? ""), reference: input.reference ?? "",
      });
      return { BankTransfers: [bankTransferWire(transfer)] };
    }, "createBankTransfer"),
    // Xero leaves a deleted transfer out unless `includeDeleted` asks for it.
    getBankTransfers: (...[, , where, , includeDeleted]: Args<"getBankTransfers">) =>
      call("BankTransfers", () => ({ BankTransfers: bankTransfers().filter(referenceWhere(where)).filter(t => includeDeleted || t.Status !== "DELETED") })),
    getBankTransfer: (...[, id]: Args<"getBankTransfer">) =>
      call("BankTransfers", () => ({ BankTransfers: bankTransfers().filter(t => t.BankTransferID === id) })),
  } satisfies Partial<Record<keyof Api, unknown>>;
}

/** An invoice on the wire, in the fields a list may filter by; `Date` is one the caller sent. */
type WireInvoice = { InvoiceID: string; InvoiceNumber: string; Contact: { ContactID: string }; Reference?: string; Date?: unknown };

// One reference or number, or (ALP-1343) the membership sync's: a contact, where it names one, and a range of issue days.
function invoicesWhere(where?: string): (invoice: WireInvoice) => boolean {
  if (where === undefined) return () => true;
  const [, field, value] = /^(Reference|InvoiceNumber)=="([^"\\]*)"$/.exec(where) ?? [];
  if (field !== undefined) return (i) => (field === "Reference" ? i.Reference : i.InvoiceNumber) === value;
  const membership = /^(?:Contact\.ContactID=guid\("([^"\\]+)"\) AND )?Date >= DateTime\((\d+),(\d+),1\) AND Date < DateTime\((\d+),(\d+),1\) AND Type=="ACCREC"$/.exec(where);
  if (!membership) throw new Error(`The Xero test transport does not model the where clause ${where}`);
  const [, contactID, fromYear, fromMonth, toYear, toMonth] = membership;
  const firstOf = (year?: string, month?: string) => `${year}-${month?.padStart(2, "0")}-01`;
  return (i) => {
    const issued = i.Date;
    if (typeof issued !== "string") throw new Error(`Invoice ${i.InvoiceID} has no issue day, so a range of days cannot be matched`);
    return (contactID === undefined || i.Contact.ContactID === contactID) && issued >= firstOf(fromYear, fromMonth) && issued < firstOf(toYear, toMonth);
  };
}

/** `numberCreditNotes` numbers every note as Xero does, for a suite whose officer reads the number there and types it (ALP-1198). */
export function xeroTransport(fake: XeroFake, { numberCreditNotes = false } = {}) {
  let sequence = 0;
  const key = (value?: string) => value ?? `transport:${++sequence}`;
  const failures: XeroHttpFailure[] = [];
  const afterApplyFailures = new Map<string, XeroHttpFailure | XeroTransportFailure>();
  const beforeApplyFailures = new Map<string, XeroHttpFailure>();
  const heldReplies = new Map<string, { until: Promise<void>; reached: () => void }>();
  const invoiceInputs = new Map<string, Record<string, unknown>>();
  const contactInputs = new Map<string, Record<string, unknown>>();
  const noteInputs = new Map<string, Record<string, unknown>>();
  let recalculateTax = false;

  // xero-node rejects a non-2xx reply with a JSON string, not an Error or object.
  const reject = ({ statusCode, headers = {}, body }: XeroHttpFailure) =>
    JSON.stringify({ response: { statusCode, headers, body }, body });
  // Every call first consumes an injected failure. A fake refusal leaves as
  // Xero's 400 ValidationException, carrying the fake's message.
  const call = async <T>(model: string, build: () => object, operation?: string): Promise<T> => {
    const failure = failures.shift();
    if (failure) throw reject(failure);
    const refused = operation ? beforeApplyFailures.get(operation) : undefined;
    if (refused && operation) {
      beforeApplyFailures.delete(operation);
      throw reject(refused);
    }
    let built: object;
    try { built = build(); } catch (error) {
      if (error instanceof XeroNotFoundError) throw reject({ statusCode: 404, body: { Message: error.message } });
      if (!(error instanceof XeroValidationError)) throw error;
      throw reject({ statusCode: 400, body: {
        ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred",
        Elements: [{ ValidationErrors: [{ Message: error.message }] }],
      } });
    }
    const held = operation ? heldReplies.get(operation) : undefined;
    if (held && operation) {
      heldReplies.delete(operation);
      held.reached();
      await held.until;
    }
    const lostReply = operation ? afterApplyFailures.get(operation) : undefined;
    if (lostReply && operation) {
      afterApplyFailures.delete(operation);
      if ("transportError" in lostReply) throw Object.assign(new Error(`socket ${lostReply.transportError}`), { code: lostReply.transportError });
      throw reject(lostReply);
    }
    return { response: { statusCode: 200, headers: {} }, body: ObjectSerializer.deserialize(built, model) } as T;
  };
  const takeRecalculate = () => { const value = recalculateTax; recalculateTax = false; return value; };
  const one = <T>(items: T[] | undefined): T => {
    const [item, ...rest] = items ?? [];
    if (item === undefined || rest.length) throw new Error("The Xero test transport models one document per request");
    return item;
  };

  const paymentWire = (p: Snapshot["payments"][number]) => ({
    PaymentID: p.paymentID, Amount: p.amountCents / 100, Status: p.status,
    ...(p.reference === undefined ? {} : { Reference: p.reference }),
    ...(p.date === undefined ? {} : { Date: p.date }),
    ...(p.invoiceID !== undefined
      ? { PaymentType: "ACCRECPAYMENT", Invoice: { InvoiceID: p.invoiceID } }
      : { PaymentType: "ARCREDITPAYMENT", CreditNote: { CreditNoteID: p.creditNoteID } }),
  });
  const pay = (input: Args<"createPayment">[1], idempotencyKey?: string) => {
    const invoiceID = input.invoice?.invoiceID;
    const payment = invoiceID
      ? fake.payInvoice(key(idempotencyKey), invoiceID, cents(input.amount), input.reference)
      : fake.payCreditNote(key(idempotencyKey), input.creditNote?.creditNoteID ?? "", cents(input.amount));
    return { Payments: [paymentWire(payment)] };
  };
  const appliedCashCredits = (state: Snapshot, invoiceID: string, kind: "OVERPAYMENT" | "PREPAYMENT") =>
    state.cashCredits.filter(c => c.kind === kind).flatMap(c => {
      const appliedCents = state.cashAllocations.filter(a => a.cashCreditID === c.cashCreditID && a.invoiceID === invoiceID).reduce((sum, a) => sum + a.amountCents, 0);
      return appliedCents === 0 ? [] : [{ [kind === "OVERPAYMENT" ? "OverpaymentID" : "PrepaymentID"]: c.cashCreditID, Date: c.date, Total: c.totalCents / 100, AppliedAmount: appliedCents / 100 }];
    });
  const invoices = () => {
    const state = fake.snapshot();
    return invoiceWire(fake).Invoices.map(wire => {
      const invoice = state.invoices.find(i => i.invoiceID === wire.InvoiceID)!;
      return {
        ...invoiceInputs.get(wire.InvoiceID), ...wire,
        Contact: { ContactID: invoice.contactID },
        ...(invoice.reference === undefined ? {} : { Reference: invoice.reference }),
        AmountPaid: invoice.amountPaidCents / 100, AmountCredited: invoice.amountCreditedCents / 100,
        Payments: state.payments.filter(p => p.invoiceID === invoice.invoiceID && p.status !== "DELETED").map(paymentWire),
        // #5204: the overpayments and prepayments applied to the invoice, one entry per document, as Xero lists them.
        Overpayments: appliedCashCredits(state, invoice.invoiceID, "OVERPAYMENT"),
        Prepayments: appliedCashCredits(state, invoice.invoiceID, "PREPAYMENT"),
      };
    });
  };
  const notes = () => {
    const state = fake.snapshot();
    return state.creditNotes.map(n => ({
      ...noteInputs.get(n.creditNoteID),
      CreditNoteID: n.creditNoteID, ...(numberCreditNotes ? { CreditNoteNumber: `CN-${n.creditNoteID}` } : {}), Type: "ACCRECCREDIT", CurrencyCode: "NZD", Contact: { ContactID: n.contactID },
      Status: n.status, Total: n.totalCents / 100, RemainingCredit: n.remainingCreditCents / 100,
      Allocations: state.allocations.filter(a => a.creditNoteID === n.creditNoteID).map(allocationWire),
      Payments: state.payments.filter(p => p.creditNoteID === n.creditNoteID && p.status !== "DELETED").map(paymentWire),
    }));
  };
  const allocationWire = (a: Snapshot["allocations"][number]) => ({ AllocationID: a.allocationID, Invoice: { InvoiceID: a.invoiceID }, Amount: a.amountCents / 100 });
  // #5204: overpayments and prepayments, as Xero lists them.
  const cashCredits = (kind: "OVERPAYMENT" | "PREPAYMENT") => {
    const state = fake.snapshot();
    return state.cashCredits.filter(c => c.kind === kind).map(c => ({
      [kind === "OVERPAYMENT" ? "OverpaymentID" : "PrepaymentID"]: c.cashCreditID,
      Type: kind === "OVERPAYMENT" ? "RECEIVE-OVERPAYMENT" : "RECEIVE-PREPAYMENT",
      Contact: { ContactID: c.contactID }, Date: c.date, Status: c.status, CurrencyCode: "NZD",
      Total: c.totalCents / 100, RemainingCredit: c.remainingCents / 100,
      Allocations: state.cashAllocations.filter(a => a.cashCreditID === c.cashCreditID).map(cashAllocationWire),
    }));
  };
  const cashAllocationWire = (a: Snapshot["cashAllocations"][number]) => ({ AllocationID: a.allocationID, Invoice: { InvoiceID: a.invoiceID }, Amount: a.amountCents / 100, Date: "2026-07-01" });
  // #5204: one allocation per request, keyed like every other write; a delete takes no key.
  const allocateCash = (id: string, body: { allocations?: Array<{ invoice: { invoiceID?: string }; amount: number }> }, idempotencyKey?: string) => call("Allocations", () => {
    const input = one(body.allocations);
    const allocation = fake.allocateCashCredit(key(idempotencyKey), id, input.invoice.invoiceID ?? "", cents(input.amount));
    return { Allocations: [cashAllocationWire(allocation)] };
  });
  const deleteCash = (id: string, allocationID: string) => call("Allocation", () => ({
    ...cashAllocationWire(fake.deleteCashAllocation(id, allocationID)), IsDeleted: true,
  }));
  const statusWhere = (where?: string) => {
    if (where === undefined) return () => true;
    const status = /^Status=="([A-Z]+)"$/.exec(where)?.[1];
    if (status === undefined) throw new Error(`The Xero test transport does not model the where clause ${where}`);
    return (c: { Status: string }) => c.Status === status;
  };
  // The stored input goes first so the fake's identity always wins.
  const contacts = () => fake.snapshot().contacts.map(c => ({ ...contactInputs.get(c.contactID), ContactID: c.contactID, Name: c.memberId, ContactStatus: "ACTIVE" }));
  // #5476: groups as Xero lists them; only a single-contact read carries a contact's groups.
  const groupWire = (g: Snapshot["contactGroups"][number]) => ({ ContactGroupID: g.contactGroupID, Name: g.name, Status: g.status });
  const groupsOf = (contactID: string) => fake.snapshot().contactGroups.filter(g => g.contactIDs.includes(contactID)).map(groupWire);
  const contactsWhere = (where?: string) => {
    if (where === undefined) return () => true;
    const email = /^EmailAddress="([^"]*)"$/.exec(where);
    const address = email?.[1];
    if (address === undefined) throw new Error(`The Xero test transport does not model the where clause ${where}`);
    return (c: Record<string, unknown>) => String(c.EmailAddress ?? "").toLowerCase() === address.toLowerCase();
  };

  // Xero's paging: without `page` every match, with it one slice of `pageSize` (default 100).
  const paged = <T>(items: T[], page?: number, pageSize = 100) =>
    page === undefined ? items : items.slice((page - 1) * pageSize, page * pageSize);

  // Each signature is the SDK's positional one, so argument slots are compiler-checked.
  const api = {
    // #4997: the organisation record, carrying the lock dates the fake enforces.
    getOrganisations: () => call("Organisations", () => {
      const { periodLockDate, endOfYearLockDate } = fake.lockDates();
      return { Organisations: [{ OrganisationID: "test-organisation", Name: "Xero fake organisation", BaseCurrency: "NZD", PeriodLockDate: xeroJsonDate(periodLockDate), EndOfYearLockDate: xeroJsonDate(endOfYearLockDate) }] };
    }),
    getTaxRates: () => call("TaxRates", () => ({
      TaxRates: Object.entries(XERO_FAKE_TAX_RATES).map(([taxType, rate]) => ({
        TaxType: taxType, Name: XERO_FAKE_TAX_RATE_USE[taxType]!.name, Status: "ACTIVE", EffectiveRate: rate / 100, DisplayTaxRate: rate / 100,
        CanApplyToRevenue: XERO_FAKE_TAX_RATE_USE[taxType]!.revenue, CanApplyToExpenses: XERO_FAKE_TAX_RATE_USE[taxType]!.expenses,
      })),
    })),
    getInvoice: (...[, id]: Args<"getInvoice">) =>
      call("Invoices", () => ({ Invoices: invoices().filter(i => i.InvoiceID === id) }), "getInvoice"),
    getInvoices: (...[, , where, , iDs, , contactIDs, statuses, page, , , , , pageSize]: Args<"getInvoices">) => call("Invoices", () => {
      const matches = invoicesWhere(where);
      return { Invoices: paged(invoices().filter(i => matches(i) && (!iDs?.length || iDs.includes(i.InvoiceID)) && (!contactIDs?.length || contactIDs.includes(i.Contact.ContactID)) && (!statuses?.length || statuses.includes(i.Status))), page, pageSize) };
    }, "getInvoices"),
    createInvoices: (...[, body, , , idempotencyKey]: Args<"createInvoices">) => call("Invoices", () => {
      const input = one(body.invoices);
      if (String(input.type) !== "ACCREC" || String(input.status) !== "AUTHORISED") throw new Error("Only authorised ACCREC invoices are modelled");
      const stored = withLineTax(ObjectSerializer.serialize(input, "Invoice"), takeRecalculate());
      const invoice = fake.createInvoice(key(idempotencyKey), input.contact?.contactID ?? "", linesTotalCents(input), input.reference);
      // A replay returns the original document, so only the first request's fields are kept.
      if (!invoiceInputs.has(invoice.invoiceID)) invoiceInputs.set(invoice.invoiceID, stored);
      return { Invoices: invoices().filter(i => i.InvoiceID === invoice.invoiceID) };
    }, "createInvoices"),
    updateInvoice: (...[, id, body]: Args<"updateInvoice">) => call("Invoices", () => {
      const input = one(body.invoices);
      const current = fake.snapshot().invoices.find(i => i.invoiceID === id);
      if (!current) throw new XeroValidationError("Object not found");
      if (current.status !== "AUTHORISED") throw new XeroValidationError("Invoice not of valid status for modification");
      if (linesTotalCents(input) !== current.totalCents) throw new Error("The Xero test transport models invoice updates that keep the total only");
      const recalculate = takeRecalculate();
      invoiceInputs.set(id, withLineTax({ ...invoiceInputs.get(id), ...ObjectSerializer.serialize(input, "Invoice") }, recalculate));
      return { Invoices: invoices().filter(i => i.InvoiceID === id) };
    }),
    getContact: (...[, id]: Args<"getContact">) =>
      call("Contacts", () => ({ Contacts: contacts().filter(c => c.ContactID === id).map(c => ({ ...c, ContactGroups: groupsOf(c.ContactID) })) })),
    getContactGroups: (...[, where]: Args<"getContactGroups">) => call("ContactGroups", () => {
      if (where !== undefined) throw new Error(`The Xero test transport does not model the where clause ${where}`);
      return { ContactGroups: fake.snapshot().contactGroups.map(groupWire) };
    }),
    getContactGroup: (...[, id]: Args<"getContactGroup">) => call("ContactGroups", () => {
      const state = fake.snapshot();
      const group = state.contactGroups.find(g => g.contactGroupID === id);
      if (!group) throw new XeroNotFoundError("The resource you're looking for cannot be found");
      const names = new Map(contacts().map(c => [c.ContactID, c.Name]));
      return { ContactGroups: [{ ...groupWire(group), Contacts: group.contactIDs.map(contactID => ({ ContactID: contactID, Name: names.get(contactID) })) }] };
    }),
    createContactGroupContacts: (...[, id, body, idempotencyKey]: Args<"createContactGroupContacts">) => call("Contacts", () => {
      const contactIDs = (body.contacts ?? []).map(c => c.contactID ?? "");
      fake.addContactsToGroup(key(idempotencyKey), id, contactIDs);
      return { Contacts: contactIDs.map(contactID => ({ ContactID: contactID })) };
    }, "createContactGroupContacts"),
    deleteContactGroupContact: (...[, id, contactID]: Args<"deleteContactGroupContact">) => call("any", () => {
      fake.removeContactFromGroup(id, contactID);
      return {};
    }),
    getContacts: (...[, , where, , iDs, page, , , searchTerm, pageSize]: Args<"getContacts">) => call("Contacts", () => {
      const matches = contactsWhere(where);
      const term = searchTerm?.toLowerCase();
      return { Contacts: paged(contacts().filter(c => matches(c) && (!iDs?.length || iDs.includes(c.ContactID)) && (!term || c.Name.toLowerCase().includes(term))), page, pageSize) };
    }),
    createContacts: (...[, body, , idempotencyKey]: Args<"createContacts">) => call("Contacts", () => {
      const input = one(body.contacts);
      const contact = fake.createContact(key(idempotencyKey), input.name ?? "");
      if (!contactInputs.has(contact.contactID)) contactInputs.set(contact.contactID, ObjectSerializer.serialize(input, "Contact"));
      return { Contacts: contacts().filter(c => c.ContactID === contact.contactID) };
    }),
    updateContact: (...[, id, body]: Args<"updateContact">) => call("Contacts", () => {
      if (!fake.snapshot().contacts.some(c => c.contactID === id)) throw new XeroValidationError("Object not found");
      contactInputs.set(id, { ...contactInputs.get(id), ...ObjectSerializer.serialize(one(body.contacts), "Contact") });
      return { Contacts: contacts().filter(c => c.ContactID === id) };
    }),
    createPayment: (...[, input, idempotencyKey]: Args<"createPayment">) => call("Payments", () => pay(input, idempotencyKey)),
    createPayments: (...[, body, , idempotencyKey]: Args<"createPayments">) => call("Payments", () => pay(one(body.payments), idempotencyKey)),
    getPayment: (...[, id]: Args<"getPayment">) =>
      call("Payments", () => ({ Payments: fake.snapshot().payments.filter(p => p.paymentID === id).map(paymentWire) })),
    createCreditNotes: (...[, body, , , idempotencyKey]: Args<"createCreditNotes">) => call("CreditNotes", () => {
      const input = one(body.creditNotes);
      const stored = withLineTax(ObjectSerializer.serialize(input, "CreditNote"), takeRecalculate());
      const note = fake.createCreditNote(key(idempotencyKey), input.contact?.contactID ?? "", linesTotalCents(input));
      // #5473: a note's lines hold tax as an invoice's do; a replay keeps the first request's.
      if (!noteInputs.has(note.creditNoteID)) noteInputs.set(note.creditNoteID, stored);
      return { CreditNotes: notes().filter(n => n.CreditNoteID === note.creditNoteID) };
    }, "createCreditNotes"),
    updateCreditNote: (...[, id, body]: Args<"updateCreditNote">) => call("CreditNotes", () => {
      const input = one(body.creditNotes);
      if (String(input.status) !== "VOIDED") throw new Error("Only credit-note void updates are modelled");
      fake.voidCreditNote(id);
      return { CreditNotes: notes().filter(n => n.CreditNoteID === id) };
    }, "updateCreditNote"),
    getOverpayments: (...[, , where, , page, , pageSize]: Args<"getOverpayments">) =>
      call("Overpayments", () => ({ Overpayments: paged(cashCredits("OVERPAYMENT").filter(statusWhere(where)), page, pageSize) })),
    getPrepayments: (...[, , where, , page, , pageSize]: Args<"getPrepayments">) =>
      call("Prepayments", () => ({ Prepayments: paged(cashCredits("PREPAYMENT").filter(statusWhere(where)), page, pageSize) })),
    getOverpayment: (...[, id]: Args<"getOverpayment">) =>
      call("Overpayments", () => ({ Overpayments: cashCredits("OVERPAYMENT").filter(c => c.OverpaymentID === id) })),
    getPrepayment: (...[, id]: Args<"getPrepayment">) =>
      call("Prepayments", () => ({ Prepayments: cashCredits("PREPAYMENT").filter(c => c.PrepaymentID === id) })),
    createOverpaymentAllocations: (...[, id, body, , idempotencyKey]: Args<"createOverpaymentAllocations">) => allocateCash(id, body, idempotencyKey),
    createPrepaymentAllocations: (...[, id, body, , idempotencyKey]: Args<"createPrepaymentAllocations">) => allocateCash(id, body, idempotencyKey),
    deleteOverpaymentAllocations: (...[, id, allocationID]: Args<"deleteOverpaymentAllocations">) => deleteCash(id, allocationID),
    deletePrepaymentAllocations: (...[, id, allocationID]: Args<"deletePrepaymentAllocations">) => deleteCash(id, allocationID),
    ...bankTransactionApi(fake, { call, key, one, takeRecalculate }),
    getCreditNote: (...[, id]: Args<"getCreditNote">) =>
      call("CreditNotes", () => ({ CreditNotes: notes().filter(n => n.CreditNoteID === id) })),
    getCreditNotes: (...[, , where]: Args<"getCreditNotes">) => {
      const [, field, value] = /^(CreditNoteNumber|Reference)=="([^"]*)"$/.exec(where ?? "") ?? [];
      if (field === undefined) throw new Error(`The Xero test transport does not model the credit note list ${where}`);
      return call("CreditNotes", () => ({ CreditNotes: notes().filter((n: Record<string, unknown>) => n[field] === value) }));
    },
    createCreditNoteAllocation: (...[, id, body, , idempotencyKey]: Args<"createCreditNoteAllocation">) => call("Allocations", () => {
      const input = one(body.allocations);
      const allocation = fake.allocate(key(idempotencyKey), id, input.invoice.invoiceID ?? "", cents(input.amount));
      return { Allocations: [allocationWire(allocation)] };
    }, "createCreditNoteAllocation"),
  } satisfies Partial<Record<keyof Api, unknown>>;

  return {
    tenantId: "test-tenant",
    xero: strictTestClient<XeroClient>("Xero", { accountingApi: strictTestClient<Api>("Xero", api) }),
    /** Queue an HTTP failure for the next call, e.g. a 429 with `x-rate-limit-problem: day`. */
    failNext(failure: XeroHttpFailure) { failures.push(failure); },
    /** The next call of this operation is refused before anything is read or written, e.g. a 429; other calls go through. */
    failBeforeApply(operation: "createInvoices" | "getInvoice" | "createCreditNotes" | "createBankTransactions" | "createBankTransfer", failure: XeroHttpFailure) { beforeApplyFailures.set(operation, failure); },
    /** The write lands, then the caller loses the reply (an HTTP status, or none at all); a later read sees the write. */
    failAfterApply(operation: "createInvoices" | "createCreditNotes" | "createCreditNoteAllocation" | "updateCreditNote" | "createBankTransactions" | "createBankTransfer" | "createContactGroupContacts", failure: XeroHttpFailure | XeroTransportFailure) { afterApplyFailures.set(operation, failure); },
    /** The next call of this operation runs, then its reply waits until the returned function is called: a request still in flight while another runs. `reached` resolves once a call is waiting. */
    holdReplyAfterApply(operation: "createInvoices" | "createCreditNotes" | "getInvoice" | "getInvoices"): (() => void) & { reached: Promise<void> } {
      let release = () => {};
      let markReached = () => {};
      const until = new Promise<void>((resolve) => { release = resolve; });
      const reached = new Promise<void>((resolve) => { markReached = resolve; });
      heldReplies.set(operation, { until, reached: markReached });
      return Object.assign(release, { reached });
    },
    /** Make the next invoice, credit note or Spend/Receive Money create, or invoice update, work every line's tax out itself, ignoring any sent (#5208, #5473). */
    recalculateTaxNext() { recalculateTax = true; },
  };
}
