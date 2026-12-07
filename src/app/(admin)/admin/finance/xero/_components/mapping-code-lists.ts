import { ACCOUNT_MAPPING_KEYS, mappingCodeMissingFromChart } from "@/lib/xero-account-mapping-keys"
import type { MappingsForm } from "./mappings-form-changes"
import { CREDIT_ITEM_MAPPING_KEYS } from "./shared"

/**
 * The picker value for "no code" in the Account Mapping screen's account and
 * item pickers: never an account or item code, and never sent to a route.
 */
export const NO_MAPPING_CODE = "__none__"

/**
 * Whether a chosen code should be marked on screen as not in the Xero list it
 * was picked from (#5753). An empty list (Xero not connected, or nothing read
 * yet) says nothing, so there is nothing to mark. The code itself is read as
 * the save reads it (`mappingCodeMissingFromChart`), whose own empty-list
 * answer the save's refusal relies on and is left as it is.
 */
export function codeNotInXeroList(
  code: string | null | undefined,
  list: readonly { code: string }[],
): boolean {
  return list.length > 0 && mappingCodeMissingFromChart(code, list)
}

/**
 * The fields on the form whose chosen code the given lists do not hold, each
 * as a stable key. `hutFeeCellKeys` limits the hut-fee grid to the cells it
 * shows, so a stored cell with no column is never counted.
 */
export function fieldsNotInXeroLists(
  form: MappingsForm,
  accounts: readonly { code: string }[],
  items: readonly { code: string }[],
  hutFeeCellKeys: readonly string[],
): Set<string> {
  const fields = new Set<string>()
  for (const key of ACCOUNT_MAPPING_KEYS) {
    if (codeNotInXeroList(form.accounts[key]?.code, accounts)) fields.add(`account:${key}`)
  }
  for (const key of CREDIT_ITEM_MAPPING_KEYS) {
    if (codeNotInXeroList(form.accounts[key]?.itemCode, items)) fields.add(`credit:${key}`)
  }
  for (const key of hutFeeCellKeys) {
    if (codeNotInXeroList(form.hutFees[key]?.itemCode, items)) fields.add(`hutFee:${key}`)
  }
  for (const [key, value] of Object.entries(form.joiningFees)) {
    if (codeNotInXeroList(value.itemCode, items)) fields.add(`joiningFee:${key}`)
  }
  return fields
}
