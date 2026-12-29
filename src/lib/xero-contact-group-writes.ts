/**
 * The Xero writes of one member's managed contact-group sync (E8 #1934,
 * #5476): the planned adds, then the planned removes, each through
 * `callXeroApi` so its retries and rate limits apply. The caller owns the
 * ledger operation and the contact reads around these writes.
 */

import type { Contacts, XeroClient } from "xero-node";
import logger from "@/lib/logger";
import { callXeroApi } from "@/lib/xero-api-client";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import type { XeroGroupRef } from "@/lib/xero-member-grouping";
import { buildXeroIdempotencyKey } from "@/lib/xero-sync";

export interface ManagedContactGroupWrites {
  addedGroupIds: string[];
  removedGroupIds: string[];
  /**
   * Planned removes that 404'd — the contact was already out of the group
   * (idempotent success), so they are NOT counted as removals.
   */
  alreadyAbsentGroupIds: string[];
}

/**
 * Add before remove, one add per planned group under its own key. An add
 * failure (incl. HTTP 404 — e.g. the target group was deleted in Xero)
 * throws, for the caller to ledger; a remove-404 is already-absent success.
 */
export async function applyManagedContactGroupWrites(params: {
  xero: XeroClient;
  tenantId: string;
  memberId: string;
  xeroContactId: string;
  /** The ledger operation's id: the per-operation nonce in each add key. */
  operationId: string;
  groupsToAdd: XeroGroupRef[];
  groupIdsToRemove: string[];
}): Promise<ManagedContactGroupWrites> {
  const { xero, tenantId, memberId, xeroContactId } = params;
  const result: ManagedContactGroupWrites = {
    addedGroupIds: [],
    removedGroupIds: [],
    alreadyAbsentGroupIds: [],
  };

  for (const groupToAdd of params.groupsToAdd) {
    const contacts: Contacts = { contacts: [{ contactID: xeroContactId }] };
    // Include the operation id as a per-operation nonce: retries inside
    // this operation share the key, but a legitimate later re-add (e.g.
    // tier flips back in the 6 minutes or so Xero remembers a key) gets a fresh
    // key instead of being silently swallowed by Xero.
    const addIdempotencyKey = buildXeroIdempotencyKey(
      "contact",
      xeroContactId,
      "contact-group-add",
      `${groupToAdd.id}:${params.operationId}`,
      "v2"
    );
    await callXeroApi(
      () =>
        xero.accountingApi.createContactGroupContacts(
          tenantId,
          groupToAdd.id,
          contacts,
          addIdempotencyKey
        ),
      {
        operation: "createContactGroupContacts",
        resourceType: "CONTACT_GROUP",
        workflow: "syncManagedXeroContactGroupForMember",
        context: `createContactGroupContacts(${groupToAdd.id}, ${xeroContactId})`,
      }
    );
    result.addedGroupIds.push(groupToAdd.id);
  }

  for (const groupId of params.groupIdsToRemove) {
    try {
      await callXeroApi(
        () => xero.accountingApi.deleteContactGroupContact(tenantId, groupId, xeroContactId),
        {
          operation: "deleteContactGroupContact",
          resourceType: "CONTACT_GROUP",
          workflow: "syncManagedXeroContactGroupForMember",
          context: `deleteContactGroupContact(${groupId}, ${xeroContactId})`,
        }
      );
      result.removedGroupIds.push(groupId);
    } catch (removeError) {
      // A remove-404 means the contact is already out of the group — treat as
      // idempotent success rather than failing the whole operation, but
      // record it separately so it is never counted as a removal.
      if (getXeroErrorStatusCode(removeError) === 404) {
        logger.info(
          { memberId, xeroContactId, groupId },
          "Xero contact already absent from managed group (404 on remove) — treated as success"
        );
        result.alreadyAbsentGroupIds.push(groupId);
        continue;
      }
      throw removeError;
    }
  }

  return result;
}
