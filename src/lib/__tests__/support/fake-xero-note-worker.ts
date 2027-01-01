/**
 * The REAL outbox worker (`processQueuedXeroOutboxOperations`) for one queued
 * refund or account-credit note, against a fake Xero client: no provider call.
 * It returns what Xero was asked to raise, in cents, so a real-PostgreSQL suite
 * asserts what was SENT rather than what was queued: the worker sizes a note
 * again when it runs (#4287, ALP-1117).
 *
 * Imported lazily inside the call, so a suite that sets `DATABASE_URL` in its
 * `beforeAll` has done so before the worker's modules load.
 */
import { vi } from "vitest";

export async function raiseQueuedNote(operationId: string, noteId: string): Promise<number[]> {
  const sent: number[] = [];
  const xero = {
    accountingApi: {
      createCreditNotes: async (_t: string, body: { creditNotes: Array<{ lineItems: Array<{ unitAmount: number; quantity?: number }> }> }) => {
        // An edit's note itemises what changed, so its total is every line's (ALP-1230).
        const total = body.creditNotes[0]!.lineItems.reduce((sum, line) => sum + line.unitAmount * (line.quantity ?? 1), 0);
        sent.push(Math.round(total * 100));
        return { body: { creditNotes: [{ creditNoteID: noteId, creditNoteNumber: `CN-${noteId}`, total, remainingCredit: total, status: "AUTHORISED", payments: [] }] } };
      },
      getCreditNote: async () => ({ body: { creditNotes: [] } }),
      // #3993: an edit's note first reads what the invoice still owes. As
      // the allocation below always lands, the invoice can take the note.
      getInvoice: async () => ({ body: { invoices: [{ status: "AUTHORISED", amountDue: 1000 }] } }),
      createCreditNoteAllocation: async (_t: string, _id: string, body: unknown) => ({ body }),
    },
  };
  const { prisma } = await import("@/lib/prisma");
  const apiClient = await import("@/lib/xero-api-client");
  const contacts = await import("@/lib/xero-contacts");
  const invoicedParty = await import("@/lib/organisation-xero-contacts");
  const invoicePayments = await import("@/lib/xero-invoice-payments");
  const spies = [
    vi.spyOn(apiClient, "getAuthenticatedXeroClient").mockResolvedValue({ xero, tenantId: "tenant-fake-note-worker" } as never),
    vi.spyOn(apiClient, "callXeroApi").mockImplementation(((call: () => unknown) => call()) as never),
    vi.spyOn(invoicedParty, "findOrCreateXeroContactForInvoicedParty").mockResolvedValue("contact-fake-note-worker"),
    vi.spyOn(contacts, "retryXeroWriteWithContactRepair").mockImplementation((async (opts: { run: (input: { contactId: string }) => unknown; currentContactId: string }) =>
      opts.run({ contactId: opts.currentContactId })) as never),
    vi.spyOn(invoicePayments, "resolveRefundSettlement").mockResolvedValue({ kind: "unsettled", reason: "fake Xero" }),
  ];
  try {
    // Oldest first is the worker's order: this row goes first, alone.
    await prisma.$executeRaw`UPDATE "XeroSyncOperation" SET "createdAt" = ${new Date("2000-01-01T00:00:00.000Z")} WHERE "id" = ${operationId}`;
    const { processQueuedXeroOutboxOperations } = await import("@/lib/xero-operation-outbox");
    await processQueuedXeroOutboxOperations({ limit: 1 });
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
  return sent;
}
