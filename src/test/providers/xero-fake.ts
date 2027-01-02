import { CLUB_CURRENCY_FALLBACK } from "@/lib/club-format";
import { isCalendarDate } from "@/lib/club-time";

import { createReplayWriter } from "./replay-write";

/** Stateful, cent-based subset of Xero Accounting. No transport or credentials. */
type Contact = { contactID: string; memberId: string };
type Invoice = {
  invoiceID: string; contactID: string; totalCents: number; reference?: string;
  status: "AUTHORISED" | "PAID" | "VOIDED";
};
type CreditNote = {
  creditNoteID: string; contactID: string; totalCents: number;
  status: "AUTHORISED" | "PAID" | "VOIDED";
};
type Payment = { paymentID: string; amountCents: number; status: "AUTHORISED" | "DELETED"; reference?: string; date?: string } &
  ({ invoiceID: string; creditNoteID?: never } | { creditNoteID: string; invoiceID?: never });
type Allocation = { allocationID: string; creditNoteID: string; invoiceID: string; amountCents: number };
/** A receive overpayment or prepayment: money a contact paid that no invoice has taken (#5204). */
type CashCredit = {
  cashCreditID: string; kind: "OVERPAYMENT" | "PREPAYMENT"; contactID: string; date: string;
  totalCents: number; remainingCents: number; status: "AUTHORISED" | "PAID" | "VOIDED";
};
/**
 * #5527: a receive-overpayment bank transaction: money into a bank account that
 * Xero holds as an overpayment for the contact. Two ids, as in Xero: the bank
 * transaction's own, and the overpayment's, which allocations name.
 */
type BankTransaction = {
  bankTransactionID: string; overpaymentID: string; contactID: string; bankAccountCode: string; date: string;
  reference: string; totalCents: number; status: "AUTHORISED" | "DELETED"; isReconciled: boolean; currencyCode: string;
};
/**
 * #4997: a Spend Money or Receive Money bank transaction: money out of, or into,
 * a bank account, coded to the lines' accounts. `totalCents` is the lines'
 * tax-inclusive sum; the transport keeps each line's tax.
 */
type SpendReceiveTransaction = {
  bankTransactionID: string; type: "SPEND" | "RECEIVE"; contactID: string; bankAccountCode: string; date: string;
  reference: string; totalCents: number; status: "AUTHORISED" | "DELETED" | "VOIDED"; isReconciled: boolean; currencyCode: string;
};
/** #4997: money moved between two of the organisation's bank accounts. */
type BankTransfer = {
  bankTransferID: string; fromBankAccountCode: string; toBankAccountCode: string; amountCents: number; date: string;
  reference: string; fromBankTransactionID: string; toBankTransactionID: string; status: "AUTHORISED" | "DELETED";
};
/** #5204: part of an overpayment or prepayment applied to one invoice. */
type CashAllocation = { allocationID: string; cashCreditID: string; invoiceID: string; amountCents: number };
/**
 * #5476: a contact group the club made in Xero. A deleted group keeps its id
 * and its status reads DELETED, as in Xero; it takes no more contacts.
 */
type ContactGroup = { contactGroupID: string; name: string; status: "ACTIVE" | "DELETED"; contactIDs: string[] };

export class XeroValidationError extends Error {
  readonly response;
  constructor(message: string) {
    super(message);
    this.name = "XeroValidationError";
    this.response = { statusCode: 400, body: { ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred", Elements: [{ ValidationErrors: [{ Message: message }] }] } };
  }
}

/** #5476: Xero's 404: the group, or the contact's membership of it, is not there. */
export class XeroNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "XeroNotFoundError";
  }
}

export class XeroFake {
  /** A prefix for minted ids, so a suite sharing a database owns distinct rows. */
  constructor(private readonly idPrefix = "") {}

  private contacts = new Map<string, Contact>();
  private invoices = new Map<string, Invoice>();
  private payments = new Map<string, Payment>();
  private creditNotes = new Map<string, CreditNote>();
  private allocations = new Map<string, Allocation>();
  private cashCredits = new Map<string, CashCredit>();
  private cashAllocations = new Map<string, CashAllocation>();
  private bankTransactions = new Map<string, BankTransaction>();
  private contactGroups = new Map<string, ContactGroup>();
  private spendReceiveTransactions = new Map<string, SpendReceiveTransaction>();
  private bankTransfers = new Map<string, BankTransfer>();
  /** #5204: while set, Xero refuses to change an allocation, as after a lock date or a closed period. */
  private periodLocked = false;
  /**
   * #4997: the organisation's period lock date and end-of-year lock date
   * (YYYY-MM-DD), each or both null. A Spend Money, Receive Money or bank
   * transfer dated on or before the later of the two is refused and nothing is
   * written. A test moves them with `setLockDate` and `setEndOfYearLockDate`,
   * and the organisation read (`lockDates`) reports them. They are separate from
   * `periodLocked`, which models only the allocation refusals #5204 needs, with
   * no date.
   */
  private periodLockDate: string | null = null;
  private endOfYearLockDate: string | null = null;
  private write = createReplayWriter(() => new XeroValidationError("Idempotency key reused with different parameters"));

  /** #5527: Xero forgets every idempotency key, as it does after its window: a resent key is a new request. */
  expireIdempotencyKeys() {
    this.write = createReplayWriter(() => new XeroValidationError("Idempotency key reused with different parameters"));
  }

  private cents(value: number) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new XeroValidationError("Amount must be positive integer cents");
  }

  private get<T>(map: Map<string, T>, id: string): T {
    const value = map.get(id);
    if (!value) throw new XeroValidationError("Object not found");
    return value;
  }

  createContact(key: string, memberId: string) {
    return this.write(key, ["contact", memberId], () => {
      if (!memberId.trim()) throw new XeroValidationError("Contact name is required");
      const contact = { contactID: `${this.idPrefix}contact-${this.contacts.size + 1}`, memberId };
      this.contacts.set(contact.contactID, contact);
      return contact;
    });
  }

  createInvoice(key: string, contactID: string, totalCents: number, reference?: string) {
    // The reference is not part of the replay identity: a replay returns the original document.
    return this.write(key, ["invoice", contactID, totalCents], () => {
      this.get(this.contacts, contactID);
      if (!Number.isSafeInteger(totalCents) || totalCents < 0) throw new XeroValidationError("Invoice total must be non-negative integer cents");
      const invoice: Invoice = { invoiceID: `${this.idPrefix}invoice-${this.invoices.size + 1}`, contactID, totalCents, reference, status: totalCents === 0 ? "PAID" : "AUTHORISED" };
      this.invoices.set(invoice.invoiceID, invoice);
      return invoice;
    });
  }

  createCreditNote(key: string, contactID: string, totalCents: number) {
    return this.write(key, ["credit", contactID, totalCents], () => {
      this.get(this.contacts, contactID);
      this.cents(totalCents);
      const note: CreditNote = { creditNoteID: `${this.idPrefix}credit-${this.creditNotes.size + 1}`, contactID, totalCents, status: "AUTHORISED" };
      this.creditNotes.set(note.creditNoteID, note);
      return note;
    });
  }

  private paid(invoiceID: string) {
    return [...this.payments.values()].filter(p => p.invoiceID === invoiceID && p.status === "AUTHORISED").reduce((n, p) => n + p.amountCents, 0);
  }

  private credited(invoiceID: string) {
    return [...this.allocations.values(), ...this.cashAllocations.values()].filter(a => a.invoiceID === invoiceID).reduce((n, a) => n + a.amountCents, 0);
  }

  private remaining(note: CreditNote) {
    const allocated = [...this.allocations.values()].filter(a => a.creditNoteID === note.creditNoteID).reduce((n, a) => n + a.amountCents, 0);
    const refunded = [...this.payments.values()].filter(p => p.creditNoteID === note.creditNoteID && p.status === "AUTHORISED").reduce((n, p) => n + p.amountCents, 0);
    return note.totalCents - allocated - refunded;
  }

  private refresh(invoice: Invoice) {
    if (invoice.status !== "VOIDED") invoice.status = invoice.totalCents === this.paid(invoice.invoiceID) + this.credited(invoice.invoiceID) ? "PAID" : "AUTHORISED";
  }

  /** `date` (YYYY-MM-DD): the day Xero says the payment was made, for a reader that dates by it (#4521). */
  payInvoice(key: string, invoiceID: string, amountCents: number, reference?: string, date?: string) {
    // As with an invoice, the reference is not part of the replay identity; nor is the day.
    return this.write(key, ["payment", invoiceID, amountCents], () => {
      this.cents(amountCents);
      const invoice = this.get(this.invoices, invoiceID);
      if (invoice.status !== "AUTHORISED") throw new XeroValidationError("Invoice not of valid status for payment");
      if (amountCents > invoice.totalCents - this.paid(invoiceID) - this.credited(invoiceID)) throw new XeroValidationError("Payment amount exceeds the amount outstanding on this document");
      const payment: Payment = { paymentID: `${this.idPrefix}payment-${this.payments.size + 1}`, invoiceID, amountCents, reference, date, status: "AUTHORISED" };
      this.payments.set(payment.paymentID, payment);
      this.refresh(invoice);
      return payment;
    });
  }

  allocate(key: string, creditNoteID: string, invoiceID: string, amountCents: number) {
    return this.write(key, ["allocation", creditNoteID, invoiceID, amountCents], () => {
      this.cents(amountCents);
      const invoice = this.get(this.invoices, invoiceID);
      const note = this.get(this.creditNotes, creditNoteID);
      if (invoice.status === "PAID") throw new XeroValidationError("The invoice you are trying to allocate to has already been paid off");
      if (invoice.status !== "AUTHORISED" || note.status !== "AUTHORISED") throw new XeroValidationError("Document not of valid status for allocation");
      if (invoice.contactID !== note.contactID) throw new XeroValidationError("Credit note and invoice must have the same contact");
      if (amountCents > this.remaining(note)) throw new XeroValidationError("Credit Note cannot be allocated as the allocation amount is greater than the amount remaining on the Credit Note");
      if (amountCents > invoice.totalCents - this.paid(invoiceID) - this.credited(invoiceID)) throw new XeroValidationError("Credit Note cannot be allocated as amount is greater than amount outstanding");
      const allocation = { allocationID: `${this.idPrefix}allocation-${this.nextAllocation++}`, creditNoteID, invoiceID, amountCents };
      this.allocations.set(allocation.allocationID, allocation);
      if (this.remaining(note) === 0) note.status = "PAID";
      this.refresh(invoice);
      return allocation;
    });
  }
  private nextAllocation = 1;

  /** A payment on an ACCRECCREDIT records money handed back, not an allocation. */
  payCreditNote(key: string, creditNoteID: string, amountCents: number) {
    return this.write(key, ["credit-payment", creditNoteID, amountCents], () => {
      this.cents(amountCents);
      const note = this.get(this.creditNotes, creditNoteID);
      if (note.status !== "AUTHORISED") throw new XeroValidationError("Credit note not of valid status for payment");
      if (amountCents > this.remaining(note)) throw new XeroValidationError("Payment amount exceeds the amount outstanding on this document");
      const payment: Payment = { paymentID: `${this.idPrefix}payment-${this.payments.size + 1}`, creditNoteID, amountCents, status: "AUTHORISED" };
      this.payments.set(payment.paymentID, payment);
      if (this.remaining(note) === 0) note.status = "PAID";
      return payment;
    });
  }

  removeAllocation(allocationID: string) {
    const allocation = this.get(this.allocations, allocationID);
    this.allocations.delete(allocationID);
    this.get(this.creditNotes, allocation.creditNoteID).status = "AUTHORISED";
    this.refresh(this.get(this.invoices, allocation.invoiceID));
  }

  deletePayment(paymentID: string) {
    const payment = this.get(this.payments, paymentID);
    if (payment.status === "DELETED") return;
    payment.status = "DELETED";
    if (payment.invoiceID !== undefined) this.refresh(this.get(this.invoices, payment.invoiceID));
    else this.get(this.creditNotes, payment.creditNoteID).status = "AUTHORISED";
  }

  voidInvoice(invoiceID: string) {
    const invoice = this.get(this.invoices, invoiceID);
    if (this.paid(invoiceID) || this.credited(invoiceID)) throw new XeroValidationError("Invoice has payments or allocations");
    invoice.status = "VOIDED";
  }

  voidCreditNote(creditNoteID: string) {
    const note = this.get(this.creditNotes, creditNoteID);
    if (this.remaining(note) !== note.totalCents) throw new XeroValidationError("Credit note has allocations or payments");
    note.status = "VOIDED";
  }

  /** #5551: someone edits an unused note's total in Xero. Only the total changes here, never the note's lines. */
  editCreditNoteTotal(creditNoteID: string, totalCents: number) {
    const note = this.get(this.creditNotes, creditNoteID);
    this.cents(totalCents);
    if (note.status !== "AUTHORISED" || this.remaining(note) !== note.totalCents) throw new XeroValidationError("Credit note cannot be edited");
    note.totalCents = totalCents;
  }

  /** #5204: an overpayment or prepayment received from a contact, dated `date` (YYYY-MM-DD). */
  createCashCredit(key: string, kind: CashCredit["kind"], contactID: string, totalCents: number, date: string) {
    return this.write(key, ["cash-credit", kind, contactID, totalCents, date], () => {
      this.get(this.contacts, contactID);
      this.cents(totalCents);
      const cashCredit: CashCredit = {
        cashCreditID: `${this.idPrefix}${kind.toLowerCase()}-${this.cashCredits.size + 1}`,
        kind, contactID, date, totalCents, remainingCents: totalCents, status: "AUTHORISED",
      };
      this.cashCredits.set(cashCredit.cashCreditID, cashCredit);
      return cashCredit;
    });
  }

  /**
   * #5527: a receive overpayment into a bank account, as a RECEIVE-OVERPAYMENT
   * bank transaction makes it: the overpayment and the bank line together.
   */
  createReceiveOverpayment(key: string, contactID: string, bankAccountCode: string, totalCents: number, date: string, reference: string) {
    return this.write(key, ["receive-overpayment", contactID, bankAccountCode, totalCents, date, reference], () => {
      this.get(this.contacts, contactID);
      this.cents(totalCents);
      if (!bankAccountCode.trim()) throw new XeroValidationError("A bank account must be specified");
      const cashCredit: CashCredit = {
        cashCreditID: `${this.idPrefix}overpayment-${this.cashCredits.size + 1}`,
        kind: "OVERPAYMENT", contactID, date, totalCents, remainingCents: totalCents, status: "AUTHORISED",
      };
      this.cashCredits.set(cashCredit.cashCreditID, cashCredit);
      const transaction: BankTransaction = {
        bankTransactionID: `${this.idPrefix}bank-transaction-${this.bankTransactions.size + 1}`, overpaymentID: cashCredit.cashCreditID,
        contactID, bankAccountCode, date, reference, totalCents, status: "AUTHORISED", isReconciled: false, currencyCode: CLUB_CURRENCY_FALLBACK,
      };
      this.bankTransactions.set(transaction.bankTransactionID, transaction);
      return transaction;
    });
  }

  /** #5527: the treasurer matches the bank statement line to this transaction. */
  reconcileBankTransaction(bankTransactionID: string) {
    this.get(this.bankTransactions, bankTransactionID).isReconciled = true;
  }

  editBankTransaction(bankTransactionID: string, changes: Partial<Pick<BankTransaction, "bankAccountCode" | "reference" | "currencyCode">>) {
    Object.assign(this.get(this.bankTransactions, bankTransactionID), changes);
  }

  /** #5527: the treasurer deletes the transaction, and its overpayment with it. */
  deleteBankTransaction(bankTransactionID: string) {
    const transaction = this.get(this.bankTransactions, bankTransactionID);
    const cashCredit = this.get(this.cashCredits, transaction.overpaymentID);
    if (cashCredit.remainingCents !== cashCredit.totalCents) throw new XeroValidationError("Overpayment has allocations");
    transaction.status = "DELETED";
    cashCredit.status = "VOIDED";
    cashCredit.remainingCents = 0;
  }

  /** ALP-1278: the document belongs to another contact, as after its contact is merged into that one in Xero. */
  moveCashCredit(cashCreditID: string, contactID: string) {
    this.get(this.cashCredits, cashCreditID).contactID = this.get(this.contacts, contactID).contactID;
  }

  voidCashCredit(cashCreditID: string) {
    const cashCredit = this.get(this.cashCredits, cashCreditID);
    if (cashCredit.remainingCents !== cashCredit.totalCents) throw new XeroValidationError("Overpayment has allocations");
    cashCredit.status = "VOIDED";
    cashCredit.remainingCents = 0;
  }

  /**
   * #5204: apply part of an overpayment or prepayment to an invoice. Xero
   * refuses a document and invoice on different contacts (since 8 Oct 2026),
   * more than the document holds, or more than the invoice owes.
   */
  allocateCashCredit(key: string, cashCreditID: string, invoiceID: string, amountCents: number) {
    return this.write(key, ["cash-allocation", cashCreditID, invoiceID, amountCents], () => {
      this.cents(amountCents);
      const cashCredit = this.get(this.cashCredits, cashCreditID);
      const invoice = this.get(this.invoices, invoiceID);
      if (this.periodLocked) throw new XeroValidationError("The allocation date cannot be before the period lock date");
      if (invoice.status !== "AUTHORISED" || cashCredit.status !== "AUTHORISED") throw new XeroValidationError("Document not of valid status for allocation");
      if (invoice.contactID !== cashCredit.contactID) throw new XeroValidationError("The contact on the overpayment must match the contact on the invoice");
      if (amountCents > cashCredit.remainingCents) throw new XeroValidationError("Allocation amount is greater than the remaining credit");
      if (amountCents > invoice.totalCents - this.paid(invoiceID) - this.credited(invoiceID)) throw new XeroValidationError("Allocation amount is greater than amount outstanding on the invoice");
      const allocation = { allocationID: `${this.idPrefix}cash-allocation-${this.nextAllocation++}`, cashCreditID, invoiceID, amountCents };
      this.cashAllocations.set(allocation.allocationID, allocation);
      cashCredit.remainingCents -= amountCents;
      if (cashCredit.remainingCents === 0) cashCredit.status = "PAID";
      this.refresh(invoice);
      return allocation;
    });
  }

  /**
   * #5204: Xero's DELETE of one allocation. It takes no idempotency key; a
   * second delete of the same allocation is "not found". Returns the deleted
   * allocation, which Xero flags `IsDeleted`.
   */
  deleteCashAllocation(cashCreditID: string, allocationID: string) {
    const allocation = this.get(this.cashAllocations, allocationID);
    if (allocation.cashCreditID !== cashCreditID) throw new XeroValidationError("Object not found");
    if (this.periodLocked) throw new XeroValidationError("The allocation cannot be deleted because it is dated before the period lock date");
    const cashCredit = this.get(this.cashCredits, cashCreditID);
    this.cashAllocations.delete(allocationID);
    cashCredit.remainingCents += allocation.amountCents;
    cashCredit.status = "AUTHORISED";
    this.refresh(this.get(this.invoices, allocation.invoiceID));
    return allocation;
  }

  /** #5204: lock (or unlock) the period, so allocation changes are refused. */
  lockPeriod(locked = true) {
    this.periodLocked = locked;
  }

  /** #4997: set (or clear, with null) the organisation's period lock date, as the treasurer does in Xero's settings. */
  setLockDate(date: string | null) {
    if (date !== null && !isCalendarDate(date)) throw new Error("A lock date is YYYY-MM-DD");
    this.periodLockDate = date;
  }

  /** #4997: set (or clear) the end-of-year lock date, which an adviser sets in Xero. */
  setEndOfYearLockDate(date: string | null) {
    if (date !== null && !isCalendarDate(date)) throw new Error("A lock date is YYYY-MM-DD");
    this.endOfYearLockDate = date;
  }

  /** #4997: both lock dates, as the organisation record carries them. */
  lockDates() {
    return { periodLockDate: this.periodLockDate, endOfYearLockDate: this.endOfYearLockDate };
  }

  private assertOpen(date: string) {
    if (!isCalendarDate(date)) throw new XeroValidationError("A valid date must be specified");
    const locks = [this.periodLockDate, this.endOfYearLockDate].filter((lock): lock is string => lock !== null).sort();
    const lock = locks.at(-1);
    // Synthetic wording; the owner's sandbox capture (docs/TESTING.md) pins Xero's own.
    if (lock !== undefined && date <= lock) throw new XeroValidationError(`The document date cannot be on or before the lock date (${lock})`);
  }

  /**
   * #4997: a Spend Money (SPEND) or Receive Money (RECEIVE) bank transaction
   * of `totalCents`, the lines' tax-inclusive sum. The date is part of the
   * replay identity, so a key reused with another date, or other lines, is
   * Xero's mismatch.
   */
  createSpendReceiveTransaction(key: string, input: {
    type: SpendReceiveTransaction["type"]; contactID: string; bankAccountCode: string; totalCents: number; date: string; reference: string;
    /** The lines as sent (accounts, tax): part of the replay identity only, as Xero compares the whole body. */
    lines?: unknown;
  }) {
    return this.write(key, ["spend-receive", input.type, input.contactID, input.bankAccountCode, input.totalCents, input.date, input.reference, input.lines ?? null], () => {
      this.get(this.contacts, input.contactID);
      this.cents(input.totalCents);
      if (!input.bankAccountCode.trim()) throw new XeroValidationError("A bank account must be specified");
      this.assertOpen(input.date);
      const transaction: SpendReceiveTransaction = {
        bankTransactionID: `${this.idPrefix}${input.type.toLowerCase()}-${this.spendReceiveTransactions.size + 1}`,
        type: input.type, contactID: input.contactID, bankAccountCode: input.bankAccountCode, date: input.date,
        reference: input.reference, totalCents: input.totalCents, status: "AUTHORISED", isReconciled: false, currencyCode: CLUB_CURRENCY_FALLBACK,
      };
      this.spendReceiveTransactions.set(transaction.bankTransactionID, transaction);
      return transaction;
    });
  }

  /**
   * #4997: a bank transfer between two bank accounts. Xero makes a bank line
   * on each side; their ids are on the transfer.
   */
  createBankTransfer(key: string, input: { fromBankAccountCode: string; toBankAccountCode: string; amountCents: number; date: string; reference: string }) {
    return this.write(key, ["bank-transfer", input.fromBankAccountCode, input.toBankAccountCode, input.amountCents, input.date, input.reference], () => {
      this.cents(input.amountCents);
      if (!input.fromBankAccountCode.trim() || !input.toBankAccountCode.trim()) throw new XeroValidationError("A from and a to bank account must be specified");
      if (input.fromBankAccountCode === input.toBankAccountCode) throw new XeroValidationError("The from and to bank accounts must be different");
      this.assertOpen(input.date);
      const n = this.bankTransfers.size + 1;
      const transfer: BankTransfer = {
        bankTransferID: `${this.idPrefix}bank-transfer-${n}`, ...input, status: "AUTHORISED",
        fromBankTransactionID: `${this.idPrefix}bank-transfer-${n}-from`, toBankTransactionID: `${this.idPrefix}bank-transfer-${n}-to`,
      };
      this.bankTransfers.set(transfer.bankTransferID, transfer);
      return transfer;
    });
  }

  /** #4997: the treasurer deletes or voids a Spend or Receive Money in Xero; it stays listed with that status. */
  removeSpendReceiveTransaction(bankTransactionID: string, status: "DELETED" | "VOIDED") {
    this.get(this.spendReceiveTransactions, bankTransactionID).status = status;
  }

  /** #4997: the treasurer deletes a transfer in Xero; it stays listed as DELETED. */
  deleteBankTransfer(bankTransferID: string) {
    this.get(this.bankTransfers, bankTransferID).status = "DELETED";
  }

  /** #5476: the club makes a contact group in Xero by hand; the app never creates one. */
  createContactGroup(name: string) {
    const group: ContactGroup = { contactGroupID: `${this.idPrefix}contact-group-${this.contactGroups.size + 1}`, name, status: "ACTIVE", contactIDs: [] };
    this.contactGroups.set(group.contactGroupID, group);
    return structuredClone(group);
  }

  /** #5476: the club deletes the group in Xero. Its contacts leave it with it. */
  deleteContactGroup(contactGroupID: string) {
    const group = this.get(this.contactGroups, contactGroupID);
    group.status = "DELETED";
    group.contactIDs = [];
  }

  private activeGroup(contactGroupID: string) {
    const group = this.contactGroups.get(contactGroupID);
    if (!group || group.status !== "ACTIVE") throw new XeroNotFoundError("The resource you're looking for cannot be found");
    return group;
  }

  /**
   * #5476: add contacts to a group. A contact already in it stays in it once;
   * a deleted or unknown group is Xero's 404.
   */
  addContactsToGroup(key: string, contactGroupID: string, contactIDs: string[]) {
    return this.write(key, ["contact-group-add", contactGroupID, contactIDs], () => {
      const group = this.activeGroup(contactGroupID);
      for (const contactID of contactIDs) {
        this.get(this.contacts, contactID);
        if (!group.contactIDs.includes(contactID)) group.contactIDs.push(contactID);
      }
      return { contactGroupID, contactIDs };
    });
  }

  /** #5476: Xero's DELETE takes no key; a contact not in the group is a 404. */
  removeContactFromGroup(contactGroupID: string, contactID: string) {
    const group = this.activeGroup(contactGroupID);
    if (!group.contactIDs.includes(contactID)) throw new XeroNotFoundError("The resource you're looking for cannot be found");
    group.contactIDs = group.contactIDs.filter((id) => id !== contactID);
  }

  /** Snapshots are detached: a retained read can arrive after a later void. */
  snapshot() {
    return structuredClone({
      contacts: [...this.contacts.values()], cashCredits: [...this.cashCredits.values()], cashAllocations: [...this.cashAllocations.values()], payments: [...this.payments.values()], allocations: [...this.allocations.values()],
      bankTransactions: [...this.bankTransactions.values()],
      spendReceiveTransactions: [...this.spendReceiveTransactions.values()],
      bankTransfers: [...this.bankTransfers.values()],
      contactGroups: [...this.contactGroups.values()],
      invoices: [...this.invoices.values()].map(i => ({ ...i, amountPaidCents: this.paid(i.invoiceID), amountCreditedCents: this.credited(i.invoiceID), amountDueCents: i.status === "VOIDED" ? 0 : i.totalCents - this.paid(i.invoiceID) - this.credited(i.invoiceID) })),
      creditNotes: [...this.creditNotes.values()].map(n => ({ ...n, remainingCreditCents: n.status === "VOIDED" ? 0 : this.remaining(n) })),
    });
  }
}
