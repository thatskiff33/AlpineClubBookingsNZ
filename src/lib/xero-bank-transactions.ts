/**
 * THE ONE XERO WRAPPER FOR SPEND MONEY, RECEIVE MONEY AND BANK TRANSFERS, AND
 * THE BANK-TRANSACTION READER (#4997, PR 1 of 2; `INV-SSOT-001`).
 *
 * A Spend Money or Receive Money bank transaction coded to an account, and a
 * transfer between two of the organisation's bank accounts. The Stripe fee
 * and payout poster (#4997 PR 2) and the Receive Money for Stripe payments the
 * app did not create (#4621) both send through here; neither writes a second
 * wrapper. The member's-own-money receipt (#5527), a receive-overpayment bank
 * transaction, is created and checked in `xero-own-money-overpayment.ts`, but
 * reads Xero through this module too (`findXeroBankTransactionsByReference`,
 * `readXeroBankTransactionById`), so one module decodes a bank transaction.
 * One older read remains outside: the cash-credit refresh's reconciliation
 * check (`readBankTransactionReconciled` in `xero-cash-credits.ts`) reads only
 * status and `isReconciled`, without the transient breaker, and treats a 404
 * as an error; moving it here would change those answers, so it is left for
 * its own change.
 *
 * Every call goes through `callXeroApi`, so the environment write gate, the
 * metered usage row and `withXeroRetry` apply. Nothing here runs inside a
 * database transaction, and nothing here decides a date, a key or an amount:
 * the caller passes them, already worked out from its evidence. A create is
 * not checked against Xero first: a caller that may already have sent one
 * looks it up by reference itself.
 *
 * A create is sent under the caller's idempotency key. Xero is expected to
 * replay the first answer to a repeated key for a limited window (unconfirmed
 * until the owner's sandbox capture, docs/TESTING.md), so a lost reply is
 * retried under the same key and the same body. A caller that must change the
 * body (a fee re-dated after a lock refusal) changes the key with it.
 *
 * A 400 on a create proves nothing about EARLIER requests under the same key.
 * In particular Xero's answer to a key reused with a different body is a 400
 * (expected; its shape is unconfirmed), which `responseProvesXeroRefusedCreate`
 * would read as "refused, created nothing", while the first request under that
 * key may well have created the document. The wrapper rethrows that answer as
 * Xero gave it; a caller must not classify a create failure through
 * `responseProvesXeroRefusedCreate` without handling the reused-key case,
 * normally by looking the document up by its reference.
 *
 * Line tax follows the club's tax rendering (`xero-tax-rendering.ts`, the one
 * module that names a line-amount basis): the caller resolves it through
 * `xero-tax-anchors.ts` and passes it in with each line's tax category.
 *
 * `XeroPeriodLockedRefusal` is thrown only when Xero DEFINITELY refused THIS
 * request for a locked period: a 400 validation refusal, in Xero's lock
 * wording, with no earlier try in the same call unanswered
 * (`responseProvesXeroRefusedCreate`). Anything less certain is rethrown as
 * Xero gave it, so the caller retries with the same key and date. It proves
 * nothing about an EARLIER call under the same key: once Xero's key window
 * has passed, a resent key is a new request, and a document an unanswered
 * earlier call created can stand while this one is refused. So a caller that
 * re-dates after this refusal first looks the document up by its reference
 * whenever an earlier attempt went unanswered.
 *
 * A lookup matches a document by its exact reference only, never by amount
 * or date (`docs/design/member-money-ledger.md` section 7: "Missing external
 * identity is a conflict to resolve, not amount-based adoption").
 */
import { BankTransaction, BankTransfer } from "xero-node";
import { isCalendarDate } from "@/lib/club-time";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { isLockedPeriodRefusal, isXeroValidationRefusal, xeroRefusalReason } from "@/lib/xero-cash-credit-refusal";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { responseProvesXeroRefusedCreate } from "@/lib/xero-json";
import { xeroCalendarDateText } from "@/lib/xero-provider-dates";
import { xeroWhereEquals, xeroWhereValueProblem } from "@/lib/xero-where";
import type { XeroTaxCategoryKey } from "@/lib/xero-tax-categories";
import { xeroCategoryLineTax, type XeroTaxRendering } from "@/lib/xero-tax-rendering";

const BANK_TRANSACTION = "BANK_TRANSACTION";
const BANK_TRANSFER = "BANK_TRANSFER";

/** The reference limit assumed for a bank transaction and a transfer; unconfirmed until the owner's sandbox capture (docs/TESTING.md). */
export const XERO_BANK_REFERENCE_MAX_LENGTH = 255;

/** Spend Money takes money out of the bank account; Receive Money puts it in. */
export type XeroSpendReceiveKind = "SPEND" | "RECEIVE";

/** One line, gross: under an Inclusive rendering `amountCents` already holds `taxAmountCents`. */
export interface XeroSpendReceiveLine {
  description: string;
  accountCode: string;
  amountCents: number;
  /** The club's tax category the line falls in (`xero-tax-categories.ts`). */
  taxCategory: XeroTaxCategoryKey;
  /** The tax type the club mapped for that category, already checked against Xero; null when unmapped. */
  mappedTaxType: string | null;
  /**
   * The tax inside the line, sent as Xero's explicit `TaxAmount`; never worked
   * out from a rate here. Must be 0 under a NoTax rendering, which sends none.
   */
  taxAmountCents: number;
}

export interface XeroSpendReceiveInput {
  kind: XeroSpendReceiveKind;
  contactId: string;
  bankAccountCode: string;
  /** The document date, YYYY-MM-DD on the club's calendar. */
  date: string;
  reference: string;
  /** The club's tax rendering for the document's date, resolved through `xero-tax-anchors.ts`. */
  rendering: XeroTaxRendering;
  lines: readonly [XeroSpendReceiveLine, ...XeroSpendReceiveLine[]];
}

export interface XeroBankTransferInput {
  fromBankAccountCode: string;
  toBankAccountCode: string;
  amountCents: number;
  /** The document date, YYYY-MM-DD on the club's calendar. */
  date: string;
  reference: string;
}

/** What the caller sends with every create: the request key and the names its usage row and logs carry. */
export interface XeroBankWriteContext {
  idempotencyKey: string;
  workflow: string;
  context: string;
}

/** A Spend Money or Receive Money as Xero holds it. Unread fields are null, never guessed. */
export interface XeroSpendReceiveRecord {
  bankTransactionId: string;
  type: string;
  status: string;
  contactId: string | null;
  bankAccountCode: string | null;
  date: string | null;
  reference: string | null;
  totalCents: number | null;
  totalTaxCents: number | null;
  currencyCode: string | null;
  isReconciled: boolean | null;
}

/** A bank transaction of any type as Xero holds it. Unread fields are null, never guessed. */
export interface XeroBankTransactionRecord extends XeroSpendReceiveRecord {
  /** The overpayment Xero made for a receive-overpayment; null on every other type. */
  overpaymentId: string | null;
}

/** What a read sends with its call: the names its usage row and logs carry. */
export interface XeroBankReadContext {
  workflow: string;
  /** Defaults to a description naming the reference or id read. */
  context?: string;
}

/**
 * Xero answered a bank-transaction read with something that is not a document
 * list the app can trust: no list at all, a document with no id, or (by id) a
 * different document. Never the same as Xero holding nothing. `problem` lets
 * a caller word the failure for its own document.
 */
export class XeroBankTransactionReadError extends Error {
  override readonly name = "XeroBankTransactionReadError";
  constructor(readonly problem: "missing-list" | "missing-id" | "wrong-id", message: string) {
    super(message);
  }
}

/** A bank transfer as Xero holds it. */
export interface XeroBankTransferRecord {
  bankTransferId: string;
  /** AUTHORISED, or DELETED once removed in Xero; "" when Xero sent none. */
  status: string;
  fromBankAccountCode: string | null;
  toBankAccountCode: string | null;
  amountCents: number | null;
  date: string | null;
  reference: string | null;
  fromBankTransactionId: string | null;
  toBankTransactionId: string | null;
}

/**
 * Xero definitely refused this request because its date is in a locked
 * period, and this request created nothing. `cause` is Xero's own error; it
 * is not enumerable, so a caller that stores the failure records this
 * refusal's own fields rather than relying on a generic classifier to find
 * Xero's status inside it.
 */
export class XeroPeriodLockedRefusal extends Error {
  override readonly name = "XeroPeriodLockedRefusal";
  constructor(
    readonly documentDate: string,
    readonly xeroReason: string,
    options: { cause: unknown },
  ) {
    super(`Xero refused a document dated ${documentDate} because that period is locked: ${xeroReason}`, options);
  }
}

/**
 * Whether a thrown Xero error proves a lock-date refusal that created
 * nothing. Shape first (a 400 validation refusal with no unanswered earlier
 * try), then Xero's lock wording; the wording alone never counts.
 */
export function isDefiniteXeroPeriodLockRefusal(error: unknown): boolean {
  return responseProvesXeroRefusedCreate(error) && isXeroValidationRefusal(error) && isLockedPeriodRefusal(error);
}

function assertPositiveCents(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${what} must be a positive whole number of cents.`);
}

function assertText(value: string, what: string): void {
  if (!value.trim()) throw new Error(`${what} is required.`);
}

/** A reference is later searched for exactly, so it must be one `xeroWhereEquals` accepts. */
function assertReference(reference: string): void {
  const problem = xeroWhereValueProblem(reference);
  if (problem) throw new Error(`A Xero reference cannot be used: ${problem}.`);
  if (reference.length > XERO_BANK_REFERENCE_MAX_LENGTH) throw new Error(`A Xero reference is at most ${XERO_BANK_REFERENCE_MAX_LENGTH} characters.`);
}

function assertDate(date: string): void {
  if (!isCalendarDate(date)) throw new Error(`A Xero document date must be YYYY-MM-DD, not ${JSON.stringify(date)}.`);
}

function assertSpendReceive(input: XeroSpendReceiveInput): void {
  assertText(input.contactId, "A Xero contact");
  assertText(input.bankAccountCode, "A bank account code");
  assertDate(input.date);
  assertReference(input.reference);
  if (input.lines.length === 0) throw new Error("A bank transaction needs at least one line.");
  for (const line of input.lines) {
    assertText(line.description, "A line description");
    assertText(line.accountCode, "A line account code");
    assertPositiveCents(line.amountCents, "A line amount");
    if (!Number.isSafeInteger(line.taxAmountCents) || line.taxAmountCents < 0 || line.taxAmountCents > line.amountCents) {
      throw new Error("A line's tax must be whole cents, from zero up to the line amount.");
    }
    // A NoTax rendering names no tax type on any line, so it can carry no tax.
    if (lineTax(input.rendering, line).taxType === undefined && line.taxAmountCents !== 0) {
      throw new Error("A line can carry tax only where the club's tax rendering names a tax type.");
    }
  }
}

function assertTransfer(input: XeroBankTransferInput): void {
  assertText(input.fromBankAccountCode, "The from bank account code");
  assertText(input.toBankAccountCode, "The to bank account code");
  if (input.fromBankAccountCode === input.toBankAccountCode) throw new Error("A bank transfer needs two different bank accounts.");
  assertPositiveCents(input.amountCents, "A transfer amount");
  assertDate(input.date);
  assertReference(input.reference);
}

/** A line's tax type, from the club's rendering and its category; empty under NoTax. Throws when the category is unmapped. */
function lineTax(rendering: XeroTaxRendering, line: XeroSpendReceiveLine): { taxType?: string } {
  return xeroCategoryLineTax(rendering, line.taxCategory, line.mappedTaxType);
}

/**
 * The Xero body for a Spend Money or Receive Money, on the club's tax
 * rendering. A line that names a tax type carries its explicit tax; under
 * NoTax a line names neither.
 */
export function xeroSpendReceiveBody(input: XeroSpendReceiveInput): BankTransaction {
  assertSpendReceive(input);
  return {
    type: input.kind === "SPEND" ? BankTransaction.TypeEnum.SPEND : BankTransaction.TypeEnum.RECEIVE,
    contact: { contactID: input.contactId },
    bankAccount: { code: input.bankAccountCode },
    date: input.date,
    reference: input.reference,
    lineAmountTypes: input.rendering.lineAmountTypes,
    lineItems: input.lines.map((line) => {
      const tax = lineTax(input.rendering, line);
      return {
        description: line.description,
        quantity: 1,
        unitAmount: line.amountCents / 100,
        accountCode: line.accountCode,
        ...tax,
        ...(tax.taxType === undefined ? {} : { taxAmount: line.taxAmountCents / 100 }),
      };
    }),
    status: BankTransaction.StatusEnum.AUTHORISED,
  };
}

/** The Xero body for a bank transfer. */
export function xeroBankTransferBody(input: XeroBankTransferInput): BankTransfer {
  assertTransfer(input);
  return {
    fromBankAccount: { code: input.fromBankAccountCode },
    toBankAccount: { code: input.toBankAccountCode },
    amount: input.amountCents / 100,
    date: input.date,
    reference: input.reference,
  };
}

/** The fields every bank transaction carries, whatever its type. */
function readSpendReceive(raw: BankTransaction | undefined): XeroSpendReceiveRecord | null {
  if (!raw?.bankTransactionID) return null;
  return {
    bankTransactionId: raw.bankTransactionID,
    type: String(raw.type ?? ""),
    status: String(raw.status ?? ""),
    contactId: raw.contact?.contactID ?? null,
    bankAccountCode: raw.bankAccount?.code ?? null,
    date: xeroCalendarDateText(raw.date),
    reference: raw.reference ?? null,
    totalCents: providerAmountToCents(raw.total),
    totalTaxCents: providerAmountToCents(raw.totalTax),
    currencyCode: raw.currencyCode === undefined ? null : String(raw.currencyCode),
    isReconciled: raw.isReconciled ?? null,
  };
}

/** Any bank transaction as Xero sent it, or null when it carries no id. */
export function readXeroBankTransaction(raw: BankTransaction | undefined): XeroBankTransactionRecord | null {
  const record = readSpendReceive(raw);
  return record && { ...record, overpaymentId: raw?.overpaymentID ?? null };
}

function readTransfer(raw: BankTransfer | undefined): XeroBankTransferRecord | null {
  if (!raw?.bankTransferID) return null;
  return {
    bankTransferId: raw.bankTransferID,
    status: String(raw.status ?? ""),
    fromBankAccountCode: raw.fromBankAccount?.code ?? null,
    toBankAccountCode: raw.toBankAccount?.code ?? null,
    amountCents: providerAmountToCents(raw.amount),
    date: xeroCalendarDateText(raw.date),
    reference: raw.reference ?? null,
    fromBankTransactionId: raw.fromBankTransactionID ?? null,
    toBankTransactionId: raw.toBankTransactionID ?? null,
  };
}

/** Rethrow a definite lock refusal as `XeroPeriodLockedRefusal`; anything else as Xero gave it. */
function asLockRefusal(error: unknown, documentDate: string): unknown {
  return isDefiniteXeroPeriodLockRefusal(error)
    ? new XeroPeriodLockedRefusal(documentDate, xeroRefusalReason(error), { cause: error })
    : error;
}

/**
 * Create one Spend Money or Receive Money under the caller's key. Throws
 * `XeroPeriodLockedRefusal` only for a definite lock refusal.
 */
export async function createXeroSpendReceive(
  input: XeroSpendReceiveInput,
  write: XeroBankWriteContext,
): Promise<XeroSpendReceiveRecord> {
  const body = xeroSpendReceiveBody(input);
  assertText(write.idempotencyKey, "An idempotency key");
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(
    () => xero.accountingApi.createBankTransactions(tenantId, { bankTransactions: [body] }, undefined, undefined, write.idempotencyKey),
    { operation: "createBankTransactions", resourceType: BANK_TRANSACTION, workflow: write.workflow, context: write.context },
  ).catch((error: unknown) => {
    throw asLockRefusal(error, input.date);
  });
  const created = readSpendReceive(response.body.bankTransactions?.[0]);
  if (!created) throw new Error("Xero did not return the bank transaction it was sent.");
  return created;
}

/**
 * Create one bank transfer under the caller's key. Throws
 * `XeroPeriodLockedRefusal` only for a definite lock refusal.
 */
export async function createXeroBankTransfer(
  input: XeroBankTransferInput,
  write: XeroBankWriteContext,
): Promise<XeroBankTransferRecord> {
  const body = xeroBankTransferBody(input);
  assertText(write.idempotencyKey, "An idempotency key");
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(
    () => xero.accountingApi.createBankTransfer(tenantId, { bankTransfers: [body] }, write.idempotencyKey),
    { operation: "createBankTransfer", resourceType: BANK_TRANSFER, workflow: write.workflow, context: write.context },
  ).catch((error: unknown) => {
    throw asLockRefusal(error, input.date);
  });
  const created = readTransfer(response.body.bankTransfers?.[0]);
  if (!created) throw new Error("Xero did not return the bank transfer it was sent.");
  return created;
}

/**
 * Every Spend Money or Receive Money Xero lists with exactly this reference.
 * Xero is expected to list deleted and voided ones too (unconfirmed until the
 * owner's sandbox capture, docs/TESTING.md); the caller decides what a DELETED
 * or VOIDED one means. Other bank-transaction types sharing the reference are
 * left out.
 */
export async function findXeroSpendReceiveByReference(
  reference: string,
  read: { workflow: string },
): Promise<XeroSpendReceiveRecord[]> {
  assertReference(reference);
  const listed = await listBankTransactionsByReference(reference, read, readSpendReceive);
  return listed.filter((record) => {
    const spendOrReceive = record.type === String(BankTransaction.TypeEnum.SPEND) || record.type === String(BankTransaction.TypeEnum.RECEIVE);
    return spendOrReceive && record.reference === reference;
  });
}

/**
 * Every bank transaction Xero lists for this reference, exactly as Xero
 * answered: nothing is left out here for its type, its status or a reference
 * that differs from the one asked for. A caller that must prove a document is
 * or is not its own (the member's-own-money receipt) needs to see each of
 * those, so it does the checking itself.
 */
export async function findXeroBankTransactionsByReference(
  reference: string,
  read: XeroBankReadContext,
): Promise<XeroBankTransactionRecord[]> {
  return listBankTransactionsByReference(reference, read, readXeroBankTransaction);
}

/**
 * The one by-reference bank-transaction query. The reference is checked before
 * anything is asked of Xero (`XeroWhereValueError`); an answer with no list,
 * or a listed document with no id, is a `XeroBankTransactionReadError`, never
 * an empty result.
 */
async function listBankTransactionsByReference<Decoded>(
  reference: string,
  read: XeroBankReadContext,
  decode: (raw: BankTransaction) => Decoded | null,
): Promise<Decoded[]> {
  const where = xeroWhereEquals("Reference", reference);
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(
    () => xero.accountingApi.getBankTransactions(tenantId, undefined, where),
    { operation: "getBankTransactions", resourceType: BANK_TRANSACTION, workflow: read.workflow, context: read.context ?? `find bank transaction (${reference})` },
  );
  const listed = response.body.bankTransactions;
  if (!Array.isArray(listed)) throw new XeroBankTransactionReadError("missing-list", "Xero answered the bank transaction search without a list.");
  return listed.map((raw) => {
    const record = decode(raw);
    if (!record) throw new XeroBankTransactionReadError("missing-id", "Xero listed a bank transaction with no id.");
    return record;
  });
}

/**
 * One bank transaction by its Xero id. A 404 or an empty list means Xero does
 * not hold it (null); an answer with no list, or a document that carries no
 * id or another id, is a `XeroBankTransactionReadError`, never taken for
 * absence.
 */
export async function readXeroBankTransactionById(
  id: string,
  read: XeroBankReadContext,
): Promise<XeroBankTransactionRecord | null> {
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(
    () => xero.accountingApi.getBankTransaction(tenantId, id),
    { operation: "getBankTransaction", resourceType: BANK_TRANSACTION, workflow: read.workflow, context: read.context ?? `check bank transaction (${id})` },
  ).catch((error: unknown) => {
    if (getXeroErrorStatusCode(error) === 404) return null;
    throw error;
  });
  if (!response) return null;
  const listed = response.body.bankTransactions;
  if (!Array.isArray(listed)) throw new XeroBankTransactionReadError("missing-list", "Xero did not return a bank transaction list.");
  if (!listed.length) return null;
  const record = readXeroBankTransaction(listed[0]);
  if (!record) throw new XeroBankTransactionReadError("missing-id", "Xero returned a bank transaction with no id.");
  if (record.bankTransactionId !== id) throw new XeroBankTransactionReadError("wrong-id", "Xero did not identify the requested bank transaction.");
  return record;
}

/**
 * Every bank transfer Xero lists with exactly this reference, deleted ones
 * included (`includeDeleted`), so a transfer removed in Xero is seen, not
 * taken for one never made. That Xero honours the Reference filter here is
 * unconfirmed until the owner's sandbox capture (docs/TESTING.md).
 */
export async function findXeroBankTransfersByReference(
  reference: string,
  read: { workflow: string },
): Promise<XeroBankTransferRecord[]> {
  assertReference(reference);
  const { xero, tenantId } = await getAuthenticatedXeroClient();
  const response = await callXeroApi(
    () => xero.accountingApi.getBankTransfers(tenantId, undefined, xeroWhereEquals("Reference", reference), undefined, true),
    { operation: "getBankTransfers", resourceType: BANK_TRANSFER, workflow: read.workflow, context: `find bank transfer (${reference})` },
  );
  const listed = response.body.bankTransfers;
  if (!Array.isArray(listed)) throw new Error("Xero answered the bank transfer search without a list.");
  return listed.flatMap((raw) => {
    const record = readTransfer(raw);
    if (!record) throw new Error("Xero listed a bank transfer with no id.");
    return record.reference === reference ? [record] : [];
  });
}
