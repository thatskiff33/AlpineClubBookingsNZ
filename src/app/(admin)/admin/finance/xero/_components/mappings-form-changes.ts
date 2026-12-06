/**
 * What a save of the Account Mappings form sends, and so whether there is
 * anything to save (#5735).
 *
 * The section's Save is dirty-gated (docs/ARCHITECTURE.md, "Admin/member
 * layer"): an unchanged form sends nothing, so no audit row says the mappings
 * were updated when they were not. The form holds three saved parts sent by
 * two routes, and a save sends only the route whose part changed.
 *
 * "Has this part changed" and "what does the save send" are one answer
 * (INV-SSOT): `mappingsSaveRequests` returns the body for each route, or
 * `null` for a route with nothing to send, and the panel sends exactly those
 * bodies. Each check reads the body itself, never a list of its fields.
 */

import { compareOrdinal } from "@/lib/ordinal-order";

import { hutFeeSaveBody } from "./hut-fee-grid";
import type { AccountMappings, EntranceFeeMap, HutFeeMap, HutFeeSaveBody } from "./types";

/**
 * A request body with every "not set" left out and its keys in one order: a
 * missing key, `undefined`, `null` and a row with nothing set are the same.
 * Every field the body carries is kept, so a field added to a mapping row
 * later counts as a change without being named here.
 */
function withoutUnset(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map((entry) => withoutUnset(entry) ?? null);
  const set = Object.entries(value)
    .map(([key, entry]) => [key, withoutUnset(entry)] as const)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => compareOrdinal(a, b));
  return set.length > 0 ? Object.fromEntries(set) : undefined;
}

/**
 * Whether sending `current` would change what `saved` holds, for a body that
 * is sent whole: the account mappings (account codes and credit-note item
 * codes), the joining-fee item codes, and the hut-fee save body, whose `null`
 * entry clears a saved cell and so differs from it.
 */
export function saveBodyChanged(saved: object, current: object): boolean {
  return JSON.stringify(withoutUnset(saved)) !== JSON.stringify(withoutUnset(current));
}

/** The three saved parts the form edits. */
export interface MappingsForm {
  accounts: AccountMappings;
  hutFees: HutFeeMap;
  joiningFees: EntranceFeeMap;
}

/** Each part of the form beside its last saved copy. */
interface MappingsFormSnapshot {
  accounts: { saved: AccountMappings; current: AccountMappings };
  hutFees: { saved: HutFeeMap; current: HutFeeMap };
  joiningFees: { saved: EntranceFeeMap; current: EntranceFeeMap };
}

/** The body each route is sent, or `null` for a route whose part is unchanged. */
interface MappingsSaveRequests {
  /** `PUT /api/admin/xero/account-mappings`: the account codes and credit-note item codes. */
  accounts: AccountMappings | null;
  /** `PUT /api/admin/xero/item-code-mappings`: the hut-fee grid and joining-fee item codes. */
  itemCodes: { hutFees: HutFeeSaveBody; entranceFees: EntranceFeeMap } | null;
}

/**
 * What a save sends now. Both `null` is an unchanged form: there is nothing to
 * save. Each route's body is built first, and the check reads that body against
 * what the route holds (#5752): no part of a body can be sent without counting
 * as a change.
 */
export function mappingsSaveRequests({ accounts, hutFees, joiningFees }: MappingsFormSnapshot): MappingsSaveRequests {
  const accountsBody: AccountMappings = accounts.current;
  // The hut-fee body names each cleared cell `null`, which differs from the saved cell.
  const itemCodesBody = {
    hutFees: hutFeeSaveBody(hutFees.saved, hutFees.current),
    entranceFees: joiningFees.current,
  };
  const itemCodesStored = { hutFees: hutFees.saved, entranceFees: joiningFees.saved };
  return {
    accounts: saveBodyChanged(accounts.saved, accountsBody) ? accountsBody : null,
    itemCodes: saveBodyChanged(itemCodesStored, itemCodesBody) ? itemCodesBody : null,
  };
}

/** {@link mappingsSaveRequests} for the form against its last saved copy. */
export function mappingsFormRequests(saved: MappingsForm, current: MappingsForm): MappingsSaveRequests {
  return mappingsSaveRequests({
    accounts: { saved: saved.accounts, current: current.accounts },
    hutFees: { saved: saved.hutFees, current: current.hutFees },
    joiningFees: { saved: saved.joiningFees, current: current.joiningFees },
  });
}

/** Whether a save would send anything: the gate on the section's Save. */
export function mappingsFormChanged(saved: MappingsForm, current: MappingsForm): boolean {
  const requests = mappingsFormRequests(saved, current);
  return requests.accounts !== null || requests.itemCodes !== null;
}
