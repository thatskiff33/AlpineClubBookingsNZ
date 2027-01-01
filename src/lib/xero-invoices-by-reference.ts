import type { Invoice, XeroClient } from "xero-node";

import { callXeroApi } from "@/lib/xero-api-client";
import { xeroWhereEquals } from "@/lib/xero-where";

/**
 * The sales or purchase invoices Xero holds under exactly this reference, voided
 * ones included: how the app looks for an invoice an earlier send may have made
 * (`INV-INT-058`, `INV-SSOT-001`). The caller says which of them count. A read
 * that fails throws, so nobody takes "could not look" for "not there".
 */
export async function findXeroInvoicesByReference(
  { xero, tenantId }: { xero: XeroClient; tenantId: string },
  reference: string,
  call: { workflow: string; context: string },
): Promise<Invoice[]> {
  const where = xeroWhereEquals("Reference", reference);
  const response = await callXeroApi(
    () => xero.accountingApi.getInvoices(tenantId, undefined, where, undefined, undefined, undefined, undefined, undefined, 1, false),
    { operation: "getInvoices", resourceType: "INVOICE", ...call },
  );
  return response.body.invoices ?? [];
}
