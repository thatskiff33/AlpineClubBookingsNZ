/**
 * ALP-1198, ALP-1295 (`INV-INT-058`): "RESOLVE" ON A FAILED INVOICE.
 *
 * A bare mark links no invoice, so the member's payment would match nothing. A
 * booking's own invoice asks for its number or, where Xero cannot have one,
 * whether any is needed; a booking change's extra invoice asks where the change
 * was billed. Any other kind refuses Resolve where Xero never answered and its
 * Retry looks in Xero first (`unansweredInvoiceResolveRefusal`). The resolve
 * route and the operations list both read this, so they agree.
 */
import "server-only";

import type { ResolveAnswer, ResolveAnswerInput, ResolveAudit } from "@/lib/xero-resolve-answer";
import { auditResolveAnswer, refusedAnswer } from "@/lib/xero-resolve-answer";
import { supplementaryInvoiceBilledCents } from "@/lib/xero-operation-outbox-payload";
import { answerBookingInvoiceResolve, askedInvoice, bookingInvoiceAsk } from "@/lib/xero-resolve-booking-invoice";
import { answerExtraInvoiceResolve, asksWhereExtraInvoiceIs } from "@/lib/xero-resolve-extra-invoice";
import { RESOLVE_INVOICE_NOT_ASKED_MESSAGE, bookingInvoiceAlreadyNamedMessage, type ResolveInvoiceAsk } from "@/lib/xero-resolve-invoice-copy";
import type { readAttemptsBeside } from "@/lib/xero-supplementary-invoice-mark";

type Input = ResolveAnswerInput<{ invoiceNumber?: string; billedAnotherWay?: true }> & { beside: Awaited<ReturnType<typeof readAttemptsBeside>> };

/** The resolve route's invoice half: null when the row is resolved as any other. */
export async function answerInvoiceResolve(input: Input, audit: ResolveAudit): Promise<ResolveAnswer | null> {
  const answer = (await answerBookingInvoiceResolve(input, audit)) ?? (await answerExtraInvoiceResolve(input, audit));
  if (answer) return answer;
  const { invoiceNumber = null, billedAnotherWay = false } = input.offered;
  if (!(billedAnotherWay || invoiceNumber) || bookingInvoiceAsk(input.operation) !== null) return null;
  return auditResolveAnswer(refusedAnswer(409, RESOLVE_INVOICE_NOT_ASKED_MESSAGE), input, {
    refused: "Xero operation not marked resolved: it asks for no invoice",
    recorded: "",
    offered: { invoiceNumber, billedAnotherWay },
  }, audit);
}

/** What the Xero operations panel needs before an officer presses Resolve: which invoice the row asks for, for how much, or why Resolve is refused. */
export function resolveInvoicePrompt(row: Parameters<typeof bookingInvoiceAsk>[0] & Parameters<typeof asksWhereExtraInvoiceIs>[0] & { xeroObjectNumber: string | null }): {
  resolveInvoiceAsk: ResolveInvoiceAsk | null;
  resolveInvoiceAmountCents: number | null;
  resolveRefusal?: string;
} {
  const ask = bookingInvoiceAsk(row);
  const none = { resolveInvoiceAsk: null, resolveInvoiceAmountCents: null };
  if (ask === "retry") return { ...none, resolveRefusal: bookingInvoiceAlreadyNamedMessage(row.xeroObjectNumber) };
  if (ask === null && !asksWhereExtraInvoiceIs(row)) return none;
  // Null where the run stopped before it built the invoice: Resolve then reads what the booking is worth (`expectedInvoice`).
  const cents = askedInvoice(row.requestPayload)?.cents ?? supplementaryInvoiceBilledCents(row.requestPayload);
  return { resolveInvoiceAsk: ask ?? "extra", resolveInvoiceAmountCents: cents };
}
