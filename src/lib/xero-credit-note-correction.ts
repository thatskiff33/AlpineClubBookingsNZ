/** Xero-only correction of existing credit; shared with Ledger M5 (#4517, #5241). */
import { CreditNote, Invoice, type XeroClient } from "xero-node";
import { exactProviderAmountToCents } from "@/lib/money-provider-amount";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { xeroDocumentDateForClubToday } from "@/lib/xero-provider-dates";
import { buildXeroIdempotencyKey } from "@/lib/xero-sync";
import { xeroLineTax, xeroNamedLineTaxType, xeroOffsettingRendering } from "@/lib/xero-tax-rendering";
import { xeroWhereEquals, XeroWhereValueError } from "@/lib/xero-where";

type Session = { xero: XeroClient; tenantId: string };
export interface XeroCreditNoteCorrectionInput {
  noteId: string;
  cents: number;
  mode: "VOID" | "INVOICE";
  /** Stable, unique per request and note; also used to recover a lost create reply. */
  reference: string;
  keyBase: string;
  /** Durable caller fence, set before a write that might land without a reply. */
  beforeMutation?: () => Promise<void>;
}
export interface XeroCreditNoteCorrectionResult {
  xeroInvoiceId: string | null;
  xeroAllocationId: string | null;
}

/**
 * Xero's own state says this correction cannot go ahead as planned. Raised from what
 * a read (or a create's own reply) showed, so the refusal itself sends nothing. The
 * message leads with the code. Callers key on `name` and `code`, never `instanceof`,
 * as the outbox does for its own refusals.
 */
export class XeroCreditNoteCorrectionRefusal extends Error {
  constructor(
    readonly code: "NOTE_CHANGED_IN_XERO" | "NOTE_MIXED_LINES" | "CORRECTION_INVOICE_CHANGED" | "CORRECTION_ALREADY_STARTED",
    detail: string,
  ) {
    super(`${code}: ${detail}`);
    this.name = "XeroCreditNoteCorrectionRefusal";
  }
}

function meter(operation: string, resourceType: "CREDIT_NOTE" | "INVOICE" | "ALLOCATION") {
  return { operation, resourceType, workflow: "correctXeroCreditNote", context: operation } as const;
}

async function readNote({ xero, tenantId }: Session, noteId: string): Promise<CreditNote> {
  const response = await callXeroApi(() => xero.accountingApi.getCreditNote(tenantId, noteId), meter("getCreditNote", "CREDIT_NOTE"));
  const [note, ...rest] = response.body.creditNotes ?? [];
  if (!note || rest.length || note.creditNoteID !== noteId || note.type !== CreditNote.TypeEnum.ACCRECCREDIT || !note.contact?.contactID) {
    throw new XeroCreditNoteCorrectionRefusal("NOTE_CHANGED_IN_XERO", "the original credit note cannot be verified. Retry after checking Xero.");
  }
  return note;
}

/** Xero's filter for the correction's reference; a reference that cannot be searched for exactly is refused before any call. */
function correctionReferenceWhere(reference: string): string {
  try {
    return xeroWhereEquals("Reference", reference);
  } catch (error) {
    throw error instanceof XeroWhereValueError ? new Error("Invalid credit correction reference", { cause: error }) : error;
  }
}

async function findInvoices({ xero, tenantId }: Session, reference: string): Promise<Invoice[]> {
  const where = correctionReferenceWhere(reference);
  const response = await callXeroApi(() => xero.accountingApi.getInvoices(
    tenantId, undefined, where, undefined, undefined, undefined, undefined, undefined, 1, false,
  ), meter("getInvoices", "INVOICE"));
  return response.body.invoices ?? [];
}

const NO_LONGER_AN_INVOICE: ReadonlySet<Invoice.StatusEnum | undefined> = new Set([Invoice.StatusEnum.VOIDED, Invoice.StatusEnum.DELETED]);

/** What a cancel's read of a note showed, kept so the officer can be told (#5551). */
export interface XeroCreditNoteReading {
  noteId: string;
  /** Xero's own number for the note, when it sent one. */
  number: string | null;
  /** The note no longer stands, so it holds no credit. Xero voids an approved note; only a draft can be deleted. */
  voided: boolean;
  /** What the note is for, whatever has since been used of it; null when Xero sent no exact amount. */
  totalCents: number | null;
}

/**
 * Reads only, and returns what it read of the note. The caller must claim cancellation against a worker before restoring cents.
 * A correction invoice someone voided or deleted in Xero bills nothing and holds no
 * allocation, so it no longer counts. Only a VOID line can have voided the note itself;
 * an INVOICE line never changes the note's status, so a note voided some other way does
 * not hold that line's cancellation.
 */
export async function assertXeroCreditNoteCorrectionUntouched(input: { noteId: string; reference: string; mode: "VOID" | "INVOICE" }): Promise<XeroCreditNoteReading> {
  const session = await getAuthenticatedXeroClient();
  const note = await readNote(session, input.noteId);
  const invoices = (await findInvoices(session, input.reference)).filter(invoice => !NO_LONGER_AN_INVOICE.has(invoice.status));
  const noteVoided = note.status !== CreditNote.StatusEnum.AUTHORISED && note.status !== CreditNote.StatusEnum.PAID;
  if (input.mode === "VOID" && noteVoided || invoices.length) {
    throw new XeroCreditNoteCorrectionRefusal("CORRECTION_ALREADY_STARTED", "Xero already holds this correction.");
  }
  return { noteId: input.noteId, number: note.creditNoteNumber ?? null, voided: noteVoided, totalCents: exactProviderAmountToCents(note.total) };
}

/**
 * Void a whole untouched note, otherwise bill only the cents taken back and
 * allocate that invoice against the note. Never creates another credit note.
 * Each write has its own stable key and each retry reads provider state first.
 */
export async function correctXeroCreditNote(input: XeroCreditNoteCorrectionInput): Promise<XeroCreditNoteCorrectionResult> {
  if (!Number.isSafeInteger(input.cents) || input.cents <= 0 || !input.keyBase) throw new Error("Invalid credit correction amount or key");
  const session = await getAuthenticatedXeroClient();
  const { xero, tenantId } = session;
  const note = await readNote(session, input.noteId);
  // Xero refuses a key over 128 characters; the builder hashes a long one down to 120.
  const key = (step: string) => buildXeroIdempotencyKey(input.keyBase, input.noteId, step);
  // The club's calendar day (INV-DATE-019), read once so the invoice and its allocation share it.
  // A retry on a later day sends that day under the same key (`callXeroApi` records the assumption).
  const documentDate = xeroDocumentDateForClubToday(await readClubTimeZoneOutsideRequest());
  const total = exactProviderAmountToCents(note.total);
  const remaining = exactProviderAmountToCents(note.remainingCredit);
  if (input.mode === "VOID") {
    // First, whatever its total: a voided note holds no credit, which is all this line asks for. Cancel cannot
    // tell whose void it was and refuses it, so refusing a note edited and then voided here would strand the line (#5551).
    if (note.status === CreditNote.StatusEnum.VOIDED) return { xeroInvoiceId: null, xeroAllocationId: null };
    if (total !== input.cents) throw new XeroCreditNoteCorrectionRefusal("NOTE_CHANGED_IN_XERO", "the note total no longer matches the full deduction.");
    if (note.status !== CreditNote.StatusEnum.AUTHORISED || remaining !== total || note.allocations?.some(a => !a.isDeleted) || note.payments?.length) {
      throw new XeroCreditNoteCorrectionRefusal("NOTE_CHANGED_IN_XERO", "the note is no longer wholly unused; cancel and request the deduction again.");
    }
    await input.beforeMutation?.();
    const response = await callXeroApi(() => xero.accountingApi.updateCreditNote(
      tenantId, input.noteId, { creditNotes: [{ creditNoteID: input.noteId, status: CreditNote.StatusEnum.VOIDED }] }, undefined, key("void"),
    ), meter("updateCreditNote", "CREDIT_NOTE"));
    if (response.body.creditNotes?.[0]?.status !== CreditNote.StatusEnum.VOIDED) throw new Error("Xero did not confirm the credit note was voided");
    return { xeroInvoiceId: null, xeroAllocationId: null };
  }

  const lines = note.lineItems ?? [];
  const first = lines[0];
  // The note's own tax, from the one renderer (INV-CONFIG-007): null when its lines mix tax types or a taxed note names none.
  const rendering = xeroOffsettingRendering(note);
  if (!first?.accountCode || !rendering || lines.some(line => line.accountCode !== first.accountCode)) {
    throw new XeroCreditNoteCorrectionRefusal("NOTE_MIXED_LINES", "the credit note has mixed or missing account codes or tax rates; cancel this correction and ask the treasurer to check the note.");
  }
  const candidates = await findInvoices(session, input.reference);
  if (candidates.length > 1) throw new XeroCreditNoteCorrectionRefusal("CORRECTION_INVOICE_CHANGED", "several invoices use the correction reference.");
  let invoice: Invoice | undefined = candidates[0];
  if (!invoice) {
    if (note.status !== CreditNote.StatusEnum.AUTHORISED || remaining === null || remaining < input.cents) {
      throw new XeroCreditNoteCorrectionRefusal("NOTE_CHANGED_IN_XERO", "the credit note has insufficient free credit for this deduction.");
    }
    await input.beforeMutation?.();
    const response = await callXeroApi(() => xero.accountingApi.createInvoices(tenantId, { invoices: [{
      type: Invoice.TypeEnum.ACCREC,
      status: Invoice.StatusEnum.AUTHORISED,
      contact: { contactID: note.contact!.contactID },
      reference: input.reference,
      sentToContact: false,
      date: documentDate,
      dueDate: documentDate,
      currencyCode: note.currencyCode,
      lineAmountTypes: rendering.lineAmountTypes,
      lineItems: [{ description: input.reference, quantity: 1, unitAmount: input.cents / 100, accountCode: first.accountCode, ...xeroLineTax(rendering) }],
    }] }, undefined, undefined, key("invoice")), meter("createInvoices", "INVOICE"));
    invoice = response.body.invoices?.[0];
  }
  if (!invoice?.invoiceID || invoice.reference !== input.reference || invoice.type !== Invoice.TypeEnum.ACCREC ||
    invoice.contact?.contactID !== note.contact!.contactID || exactProviderAmountToCents(invoice.total) !== input.cents ||
    invoice.currencyCode !== note.currencyCode || !invoice.lineItems?.length ||
    invoice.lineItems.some(line => line.accountCode !== first.accountCode || xeroNamedLineTaxType(line) !== rendering.taxType) ||
    invoice.status !== Invoice.StatusEnum.AUTHORISED && invoice.status !== Invoice.StatusEnum.PAID) {
    throw new XeroCreditNoteCorrectionRefusal("CORRECTION_INVOICE_CHANGED", "the invoice with this reference does not match the correction; check Xero before retrying.");
  }
  const invoiceId = invoice.invoiceID;
  const allocated = (note.allocations ?? []).filter(a => !a.isDeleted && a.invoice?.invoiceID === invoiceId);
  if (allocated.length) {
    if (allocated.length !== 1 || exactProviderAmountToCents(allocated[0]!.amount) !== input.cents || !allocated[0]!.allocationID) {
      throw new XeroCreditNoteCorrectionRefusal("CORRECTION_INVOICE_CHANGED", "the correction allocation no longer matches the deduction.");
    }
    return { xeroInvoiceId: invoiceId, xeroAllocationId: allocated[0]!.allocationID! };
  }
  if (note.status !== CreditNote.StatusEnum.AUTHORISED || remaining === null || remaining < input.cents ||
    invoice.status !== Invoice.StatusEnum.AUTHORISED || exactProviderAmountToCents(invoice.amountDue) !== input.cents) {
    throw new XeroCreditNoteCorrectionRefusal("NOTE_CHANGED_IN_XERO", "the correction invoice or the credit note has already been used; check Xero and retry.");
  }
  await input.beforeMutation?.();
  const response = await callXeroApi(() => xero.accountingApi.createCreditNoteAllocation(
    tenantId, input.noteId, { allocations: [{ invoice: { invoiceID: invoiceId }, amount: input.cents / 100, date: documentDate }] }, undefined, key("allocation"),
  ), meter("createCreditNoteAllocation", "ALLOCATION"));
  const allocation = response.body.allocations?.[0];
  if (!allocation?.allocationID || allocation.invoice?.invoiceID !== invoiceId || exactProviderAmountToCents(allocation.amount) !== input.cents) {
    throw new Error("Xero did not confirm the correction allocation; retry to read its result");
  }
  return { xeroInvoiceId: invoiceId, xeroAllocationId: allocation.allocationID };
}
