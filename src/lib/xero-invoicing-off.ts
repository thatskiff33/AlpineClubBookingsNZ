/**
 * #4986: the plain-English refusals for invoicing while the `xeroIntegration`
 * module is off. Client safe (no imports): the Subscriptions panel shows the
 * same words the server refuses with. The guard that decides is
 * `xero-invoicing-guard.ts` (`INV-INT-040`).
 */

/**
 * #5655 (`INV-INT-059`): what an officer's own button answers while the module is
 * off. Nothing is queued and nothing is sent, so it says so rather than doing
 * nothing quietly.
 */
export const XERO_MODULE_OFF_MESSAGE =
  "The Xero module is off, so nothing was sent to Xero. Turn it on in Modules, then try again.";

/** #5655: the same for "Sync from Xero now", which reads rather than sends. */
export const XERO_SYNC_MODULE_OFF_MESSAGE =
  "The Xero module is off, so nothing was read from Xero. Turn it on in Modules, then try again.";

/** #5655: what the health screens say of queued work the switch is holding. */
export const XERO_WAITING_MODULE_OFF_MESSAGE = "Waiting because the Xero module is off";

/**
 * A Xero write refused because the module is off. Raised before the request is
 * built, so it carries the `preHttp` marker `isXeroCooldownRefusal` asks for:
 * the operation was never attempted and goes back to waiting, not to FAILED.
 */
export class XeroModuleOffError extends Error {
  readonly preHttp = true;
  readonly status = 409;

  constructor(message: string = XERO_MODULE_OFF_MESSAGE) {
    super(message);
    this.name = "XeroModuleOffError";
  }
}

/** By name, as `isXeroCooldownRefusal` is: a retry refusal carries it too. */
export function isXeroModuleOffRefusal(error: unknown): boolean {
  return error instanceof Error && error.name === "XeroModuleOffError";
}

/**
 * The refusal of work that can only be done in Xero: retrying a charge's invoice
 * from the Subscriptions page or from Xero Operations. Confirming is not refused
 * (#4519): it bills in the app only.
 */
export const SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE =
  "Subscription invoicing is off because Xero is not enabled, so there is no invoice work to retry.";

/**
 * #4519 (owner decision, 31 Dec 2026): what confirming does while Xero is off.
 * Shown above the preview, in the confirm dialog and in the confirm's answer.
 */
export const SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE =
  "Xero is not enabled, so these charges are billed in the app only. No Xero invoice is made or emailed for them, now or if Xero is switched on later.";

/** The approval's note to the officer, only when it raised an app-only charge. */
export const SUBSCRIPTION_BILLED_IN_APP_ONLY_ON_APPROVAL_MESSAGE =
  "Xero is not enabled, so the new subscription charge is billed in the app only. No Xero invoice will be made for it. Tell the member what they owe, and record the payment with Mark as paid (manual). For a family charge, mark every member it covers.";

/**
 * The annual-batch confirm's answer when Xero was switched off after its entry
 * check but before its charges were enqueued: the charges and their outbox
 * rows are already committed, so the officer is told they wait for Xero.
 */
export const XERO_SWITCHED_OFF_DURING_CONFIRM_MESSAGE =
  "Xero was switched off while this batch was being confirmed, so these charges are waiting for Xero. Check them before switching Xero back on.";

/**
 * The refusal a subscription writer throws while Xero is off; routes map it to
 * a 409 with its message. Lives here, not in the guard, so a test can replace
 * the guard without losing the class.
 */
export class XeroInvoicingOffError extends Error {
  readonly status = 409;

  constructor(message: string = SUBSCRIPTION_INVOICING_XERO_OFF_MESSAGE) {
    super(message);
    this.name = "XeroInvoicingOffError";
  }
}

/**
 * The joining-fee counterpart, raised on application approval. Conditional,
 * because the approval's note does not say whether a fee applies (an exempt
 * organisation, or no fee configured, owes none). The app keeps a record of the
 * fee owed (#4519) but cannot invoice it or take its payment yet.
 */
export const JOINING_FEE_INVOICING_XERO_OFF_MESSAGE =
  "Joining-fee invoicing is off because Xero is not enabled. If a joining fee applies, invoice it outside the app.";

/**
 * The preview exception raised when the subscriptionIncome mapping is not set.
 * With Xero off no mapping is needed, so a preview never raises it and the panel
 * hides one saved earlier rather than pointing at a hidden screen.
 */
export const MISSING_XERO_ACCOUNT_MAPPING_CODE = "MISSING_XERO_ACCOUNT_MAPPING";
