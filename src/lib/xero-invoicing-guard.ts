import { isEffectiveModuleEnabled } from "@/lib/admin-modules";
import { XeroInvoicingOffError, XeroModuleOffError } from "@/lib/xero-invoicing-off";
import { isXeroConnected } from "@/lib/xero-token-store";

/**
 * #4986 (`INV-INT-040`): the one module guard for every writer that hands
 * subscription or joining-fee invoice work to the Xero outbox. Invoices reach
 * members only through Xero, and the outbox worker skips every task while the
 * module is off, so work written then would wait and go out unchecked the day
 * Xero is switched back on. A writer asks here BEFORE it freezes anything: a
 * missing account mapping is not a stand-in, because a club can hold explicit
 * mappings (imported, or from before it paused Xero) with the module off.
 *
 * The effective state comes from the same reader the Xero cron uses, which
 * treats an unreadable settings row as "off": a failed read refuses.
 */
export function isXeroInvoicingEnabled(): Promise<boolean> {
  return isEffectiveModuleEnabled("xeroIntegration");
}

/** Throws `XeroInvoicingOffError` while Xero is off; the subscription writers' entry check. */
export async function assertSubscriptionInvoicingEnabled(): Promise<void> {
  if (!(await isXeroInvoicingEnabled())) throw new XeroInvoicingOffError();
}

/** Whether queued work may go to Xero now, and if not, which switch holds it. */
export type XeroSendState = "ready" | "module-off" | "disconnected";

/**
 * #5655 (`INV-INT-059`): THE rule for whether anything may be sent to Xero, the
 * module on AND Xero connected. The outbox and the retry drain ask it before they
 * scan and before each claim, so every starter obeys it without asking itself.
 * The module is read first: while it is off, being connected changes nothing.
 */
export async function readXeroSendState(): Promise<XeroSendState> {
  if (!(await isXeroInvoicingEnabled())) return "module-off";
  return (await isXeroConnected()) ? "ready" : "disconnected";
}

/** Throws `XeroModuleOffError` while the module is off; asked before any Xero write and by officers' buttons. */
export async function assertXeroModuleOn(): Promise<void> {
  if (!(await isXeroInvoicingEnabled())) throw new XeroModuleOffError();
}
