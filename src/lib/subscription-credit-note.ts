/**
 * A credit note against a membership subscription invoice, and its allocation
 * to that invoice: the Xero half both subscription credits share (#5190 PR 3).
 * The membership cancellation credit (`membership-cancellation-xero.ts`)
 * credits an invoice's whole balance; the age-up credit
 * (`subscription-age-up-credit.ts`) an explicit part of it. Each caller keeps
 * its own operation rows, links and claims; this owns only the document shape
 * and the two provider calls, so the two cannot drift apart.
 */
import { CreditNote, type LineItem, type XeroClient } from "xero-node";
import { callXeroApi } from "@/lib/xero-api-client";
import type { AccountMappingKey } from "@/lib/xero-account-mapping-keys";
import { getResolvedAccountMappingWithFallback } from "@/lib/xero-mappings";
import { providerAmountToCents } from "@/lib/money-provider-amount";
import { xeroWhereEquals } from "@/lib/xero-where";
import { xeroLineTax, type XeroTaxRendering } from "@/lib/xero-tax-rendering";

/**
 * One line for `amountCents`, under the treatment the invoice it credits was
 * charged under (#4632), on the caller's mapping: `membershipCancellationCredit`
 * (default account 203) for a cancellation, `ageUpCredit` (falling back to
 * `subscriptionIncome` while unset, owner decision 29 Nov 2026) for an age-up.
 * Refuses when no account code resolves: a note is never coded to a guessed
 * account.
 */
export async function subscriptionCreditLineItem(input: {
  mappingKey: Extract<AccountMappingKey, "membershipCancellationCredit" | "ageUpCredit">;
  description: string;
  amountCents: number;
  taxRendering: XeroTaxRendering;
}): Promise<LineItem> {
  const mapping = await getResolvedAccountMappingWithFallback(input.mappingKey);
  if (!mapping.code) {
    throw new Error(`No Xero account code is set for the ${input.mappingKey} mapping, so this credit note is not sent. Set it in Xero settings.`);
  }
  const line: LineItem = {
    description: input.description,
    quantity: 1,
    unitAmount: input.amountCents / 100,
    ...xeroLineTax(input.taxRendering),
    accountCode: mapping.code,
  };
  if (mapping.itemCode) {
    line.itemCode = mapping.itemCode;
  }
  return line;
}

/** An authorised sales credit note for one subscription line. */
export function buildSubscriptionCreditNote(input: {
  contactId: string;
  /** The club's calendar day (`xeroDocumentDateForClubToday`, INV-DATE-019). */
  date: string;
  taxRendering: XeroTaxRendering;
  lineItem: LineItem;
  reference: string;
}): CreditNote {
  return {
    type: CreditNote.TypeEnum.ACCRECCREDIT,
    contact: { contactID: input.contactId },
    date: input.date,
    lineAmountTypes: input.taxRendering.lineAmountTypes,
    lineItems: [input.lineItem],
    reference: input.reference,
    status: CreditNote.StatusEnum.AUTHORISED,
  };
}

/**
 * The live note an earlier send of this credit left in Xero, or null (ALP-1198,
 * `INV-INT-058`): Xero can make a note whose answer never reaches the app, and
 * forgets an idempotency key within minutes. The caller's reference is its own
 * record's, so any live note under it is this credit's; one that is not for the
 * same contact and amount is refused rather than adopted or made again.
 */
export async function findSubscriptionCreditNoteInXero(input: {
  xero: XeroClient;
  tenantId: string;
  reference: string;
  contactId: string;
  amountCents: number;
  workflow: string;
}): Promise<{ creditNoteId: string; creditNoteNumber: string | null } | null> {
  const response = await callXeroApi(
    () => input.xero.accountingApi.getCreditNotes(input.tenantId, undefined, xeroWhereEquals("Reference", input.reference)),
    { operation: "getCreditNotes", resourceType: "CREDIT_NOTE", workflow: input.workflow, context: `getCreditNotes(${input.reference}) before sending it again` },
  );
  const live = (response.body.creditNotes ?? []).filter((note) => note.status !== CreditNote.StatusEnum.VOIDED && note.status !== CreditNote.StatusEnum.DELETED);
  if (live.length === 0) return null;
  const [note] = live;
  if (live.length > 1 || !note.creditNoteID || note.contact?.contactID !== input.contactId || providerAmountToCents(note.total) !== input.amountCents) {
    throw new Error(`Xero already holds a credit note with the reference ${input.reference}, but it is not one note for this contact and amount, so nothing was sent. Void what does not belong there in Xero, then press Retry.`);
  }
  return { creditNoteId: note.creditNoteID, creditNoteNumber: note.creditNoteNumber ?? null };
}

/**
 * Allocate `amountCents` of a credit note to the invoice it credits. `date` is
 * read once by the caller, outside `callXeroApi`'s retried callback, so a retry
 * across club midnight sends the same date under the same key.
 */
export async function allocateSubscriptionCreditNote(input: {
  xero: XeroClient;
  tenantId: string;
  creditNoteId: string;
  invoiceId: string;
  amountCents: number;
  date: string;
  idempotencyKey: string;
  workflow: string;
}) {
  return callXeroApi(
    () =>
      input.xero.accountingApi.createCreditNoteAllocation(
        input.tenantId,
        input.creditNoteId,
        {
          allocations: [
            {
              invoice: { invoiceID: input.invoiceId },
              amount: input.amountCents / 100,
              date: input.date,
            },
          ],
        },
        undefined,
        input.idempotencyKey,
      ),
    {
      operation: "createCreditNoteAllocation",
      resourceType: "ALLOCATION",
      workflow: input.workflow,
      context: `createCreditNoteAllocation(${input.creditNoteId} -> ${input.invoiceId})`,
    },
  );
}
