/**
 * Shared admin-member Xero action wrappers.
 *
 * Both the admin members list (`/admin/members`) and member detail
 * (`/admin/members/[id]`) pages call the same four Xero contact
 * endpoints — search, link, unlink, push (create) — with the same
 * request and response shapes. The pages keep their own state
 * machines and copy because the UX diverges, but the network calls
 * live here so the request/response contract stays in one place.
 *
 * Each function throws an `Error` whose message is the sentence to show:
 * the route's own where it words the refusal, otherwise the shared rule's
 * (#5347), with the reply's recovery flags beside it. Callers put it in the
 * local error display (formError / xeroError / xeroDecisionError etc.).
 */
import type { XeroSearchResult } from "@/components/admin/xero-suggested-contact-card";
import type { XeroPartialSuccessKind } from "@/lib/xero-partial-success";
import { jsonObjectOrNull, readApiErrorBody } from "@/lib/api-error-message";
import { sendWrite, type WriteReply, type WriteWording } from "@/hooks/refused-write";
import {
  WORDED_XERO_FAULTS,
  XERO_CONTACT_SEARCH_VIEW_FORBIDDEN,
  xeroReadRefusal,
} from "@/hooks/xero-read-refusal";

interface XeroEntranceFeeInvoicePushOptions {
  createEntranceFeeInvoice: boolean;
  entranceFeeInvoiceDecision?: "CREATE" | "SKIP";
  entranceFeeInvoiceSkipReason?: string;
  entranceFeeInvoiceAmountCents?: number;
  entranceFeeInvoiceNarration?: string;
}

export interface XeroPushOptions extends XeroEntranceFeeInvoicePushOptions {
  forceCreate?: boolean;
}

export interface XeroPushResponse {
  xeroContactId: string;
  xeroLink?: string;
  entranceFeeInvoiceQueued?: boolean;
  entranceFeeInvoiceMessage?: string;
  warning?: string;
  // Member detail returns additional fields the list page ignores; allow them through.
  [key: string]: unknown;
}

export type XeroPushResult =
  | { status: "created"; data: XeroPushResponse }
  | { status: "needsDecision"; suggestedContacts: XeroSearchResult[] };

export interface XeroLinkResponse {
  contactName?: string;
  [key: string]: unknown;
}

export interface XeroActionRecovery {
  recoveryKind?: XeroPartialSuccessKind;
  xeroLinkMayHaveChanged?: boolean;
  xeroContactCreated?: boolean;
  xeroContactLinked?: boolean;
  xeroContactUnlinked?: boolean;
  xeroContactId?: string;
  memberImported?: boolean;
  memberId?: string;
  subscriptionRefreshPending?: boolean;
  subscriptionCleanupPending?: boolean;
  /** #2623 T3: the member's CONTACT ledger rows may still be ACTIVE. */
  contactLinkRowsMayRemainActive?: boolean;
  /** #2623 T3: the action's audit entry may never have been written. */
  auditEntryMayBeMissing?: boolean;
  xeroPostProcessingPending?: boolean;
}

export class AdminMemberXeroActionError extends Error {
  readonly recovery: XeroActionRecovery;

  constructor(message: string, recovery: XeroActionRecovery = {}) {
    super(message);
    this.name = "AdminMemberXeroActionError";
    this.recovery = recovery;
  }
}

/** The contact search got no answer. It only reads, so there is nothing to check first. */
export const XERO_SEARCH_NETWORK_ERROR =
  "The Xero contact search got no answer. Your selections are still here, so try again.";

const CHECK_LINK = "Reload the page and check the member's Xero link before trying again.";

/**
 * The three writes in the screens' own words, for `sendWrite` (#5347). Each can
 * be done and still go unconfirmed: the reply can be lost, and a route's last 500
 * can follow a commit, or a contact Xero created before the answer dropped. Link
 * and create keep the 502 and 503 that `getXeroApiErrorInfo` (and, on create, the
 * busy answer) words for the officer; unlink never calls Xero.
 */
const MEMBER_XERO_WRITES = {
  link: {
    failed: "Failed to link Xero contact",
    outcome: "the member was linked to the Xero contact",
    check: CHECK_LINK,
    worded: WORDED_XERO_FAULTS,
  },
  unlink: {
    failed: "Failed to unlink Xero contact",
    outcome: "the member's Xero link was removed",
    check: CHECK_LINK,
  },
  push: {
    failed: "Failed to create Xero contact",
    outcome: "a Xero contact was created for this member",
    check:
      "It may already exist and be linked, with any joining fee invoice you asked for queued. Reload the page, check the member's Xero link and search Xero for the contact before creating it again.",
    worded: WORDED_XERO_FAULTS,
  },
} satisfies Record<string, WriteWording>;

/** A write that did not come back saved, with whatever recovery flags its reply carried. */
function writeError(reply: Extract<WriteReply, { ok: false }>): AdminMemberXeroActionError {
  const recovery = (jsonObjectOrNull(reply.body) ?? {}) as XeroActionRecovery;
  return new AdminMemberXeroActionError(reply.message, readRecovery(recovery));
}

function readRecovery(data: XeroActionRecovery): XeroActionRecovery {
  return {
    ...(data.recoveryKind ? { recoveryKind: data.recoveryKind } : {}),
    ...(data.xeroLinkMayHaveChanged
      ? { xeroLinkMayHaveChanged: true }
      : {}),
    ...(data.xeroContactCreated ? { xeroContactCreated: true } : {}),
    ...(data.xeroContactLinked ? { xeroContactLinked: true } : {}),
    ...(data.xeroContactUnlinked ? { xeroContactUnlinked: true } : {}),
    ...(data.xeroContactId ? { xeroContactId: data.xeroContactId } : {}),
    ...(data.memberImported ? { memberImported: true } : {}),
    ...(data.memberId ? { memberId: data.memberId } : {}),
    ...(data.subscriptionRefreshPending
      ? { subscriptionRefreshPending: true }
      : {}),
    ...(data.subscriptionCleanupPending
      ? { subscriptionCleanupPending: true }
      : {}),
    ...(data.contactLinkRowsMayRemainActive
      ? { contactLinkRowsMayRemainActive: true }
      : {}),
    ...(data.auditEntryMayBeMissing ? { auditEntryMayBeMissing: true } : {}),
    ...(data.xeroPostProcessingPending
      ? { xeroPostProcessingPending: true }
      : {}),
  };
}

const SEARCH_FALLBACK = "Failed to search Xero contacts";

/**
 * Search Xero contacts by free-text query. Returns the raw contact list
 * including contacts already linked to other members; callers filter as
 * needed.
 */
export async function searchXeroContacts(query: string): Promise<XeroSearchResult[]> {
  let res: Response;
  try {
    res = await fetch(`/api/admin/xero/search-contacts?q=${encodeURIComponent(query)}`);
  } catch {
    throw new AdminMemberXeroActionError(XERO_SEARCH_NETWORK_ERROR);
  }
  const data = await readApiErrorBody(res);
  if (!res.ok) {
    // A read: a bare 403 says the officer cannot search, not that a save failed.
    throw new AdminMemberXeroActionError(
      xeroReadRefusal(res.status, data, SEARCH_FALLBACK, XERO_CONTACT_SEARCH_VIEW_FORBIDDEN).message,
    );
  }
  // A 200 that is not JSON is no answer, never "Xero has no such contact".
  const answer = jsonObjectOrNull(data) as { contacts?: XeroSearchResult[] } | null;
  if (answer === null) throw new AdminMemberXeroActionError(SEARCH_FALLBACK);
  return answer.contacts ?? [];
}

/**
 * Link a local member to an existing Xero contact.
 */
export async function linkMemberXeroContact(
  memberId: string,
  xeroContactId: string,
): Promise<XeroLinkResponse> {
  const reply = await sendWrite(
    () =>
      fetch(`/api/admin/members/${memberId}/xero-link`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ xeroContactId }),
      }),
    MEMBER_XERO_WRITES.link,
  );
  if (!reply.ok) throw writeError(reply);
  return reply.body as XeroLinkResponse;
}

/**
 * Unlink a local member from its Xero contact.
 */
export async function unlinkMemberXeroContact(memberId: string): Promise<void> {
  const reply = await sendWrite(
    () => fetch(`/api/admin/members/${memberId}/xero-unlink`, { method: "POST" }),
    MEMBER_XERO_WRITES.unlink,
  );
  if (!reply.ok) throw writeError(reply);
}

/**
 * Push a local member to Xero as a new contact.
 *
 * Returns `{ status: "needsDecision" }` when the server replies 409 with
 * suggested existing matches; the caller shows the decision UI and may
 * retry with `forceCreate: true` or call `linkMemberXeroContact` with a
 * chosen contact ID.
 */
export async function pushMemberToXero(
  memberId: string,
  options: XeroPushOptions,
): Promise<XeroPushResult> {
  const reply = await sendWrite(
    () =>
      fetch(`/api/admin/members/${memberId}/xero-push`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          createEntranceFeeInvoice: Boolean(options.createEntranceFeeInvoice),
          entranceFeeInvoiceDecision: options.entranceFeeInvoiceDecision,
          entranceFeeInvoiceSkipReason: options.entranceFeeInvoiceSkipReason,
          entranceFeeInvoiceAmountCents: options.entranceFeeInvoiceAmountCents,
          entranceFeeInvoiceNarration: options.entranceFeeInvoiceNarration,
          forceCreate: Boolean(options.forceCreate),
        }),
      }),
    MEMBER_XERO_WRITES.push,
  );
  if (reply.ok) return { status: "created", data: reply.body as XeroPushResponse };

  const suggestedContacts = jsonObjectOrNull(reply.body)?.suggestedContacts;
  if (reply.status === 409 && Array.isArray(suggestedContacts)) {
    return { status: "needsDecision", suggestedContacts: suggestedContacts as XeroSearchResult[] };
  }
  throw writeError(reply);
}
