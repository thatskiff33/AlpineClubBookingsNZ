"use client"

import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  MAPPING_DESCRIPTIONS,
  MAPPING_LABELS,
  mappingCodeMissingFromChart,
} from "@/lib/xero-account-mapping-keys"
import type { AccountMappings, CreditItemMappingKey, XeroItem } from "./types"

/**
 * The Xero item pickers on the Account Mapping screen: a credit-note item row,
 * and a hut-fee or joining-fee table cell. Both keep a chosen code Xero does
 * not list on screen and say so beside it (#5753).
 */

// The picker value for "no item": never an item code, and never leaves this file.
const NO_ITEM = "__none__"

/** One credit-note item mapping: its label, its picker and its notice. */
export function CreditItemRow({
  mappingKey,
  mappings,
  setMappings,
  items,
  isEditingMappings,
}: {
  mappingKey: CreditItemMappingKey
  mappings: AccountMappings
  setMappings: (update: (prev: AccountMappings) => AccountMappings) => void
  items: XeroItem[]
  isEditingMappings: boolean
}) {
  const currentItemCode = mappings[mappingKey]?.itemCode
  const matchedItem = items.find((item) => item.code === currentItemCode)
  return (
    <div className="grid grid-cols-3 items-start gap-4">
      <div>
        <p className="text-sm font-medium">{MAPPING_LABELS[mappingKey]}</p>
        <p className="text-xs text-muted-foreground">{MAPPING_DESCRIPTIONS[mappingKey]}</p>
      </div>
      <div className="col-span-2">
        {isEditingMappings ? (
          <Select value={currentItemCode ?? NO_ITEM} onValueChange={(value) => setMappings((prev) => ({ ...prev, [mappingKey]: { ...prev[mappingKey], itemCode: value === NO_ITEM ? null : value } }))}>
            <SelectTrigger aria-label={`${MAPPING_LABELS[mappingKey]} item`}><SelectValue placeholder="Select item..." /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_ITEM}><span className="text-muted-foreground">Not configured</span></SelectItem>
              <ItemOptions code={currentItemCode} items={items} />
            </SelectContent>
          </Select>
        ) : (
          <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm">{matchedItem ? `${matchedItem.code} - ${matchedItem.name}` : currentItemCode || <span className="text-muted-foreground">Not configured</span>}</p>
        )}
        <ItemNotListedNotice code={currentItemCode} items={items} />
      </div>
    </div>
  )
}

/**
 * One item code in the hut-fee or joining-fee table: its picker while editing,
 * the code otherwise, and its notice. `onChange` is given the chosen code, or
 * `null` for "Not set".
 *
 * `label` names the table cell the select sits in (row and column), because a
 * cell's headers are not a select's accessible name (#4466, axe button-name).
 */
export function ItemCodeCell({
  editing,
  code,
  items,
  label,
  onChange,
}: {
  editing: boolean
  code: string | null
  items: XeroItem[]
  label: string
  onChange: (code: string | null) => void
}) {
  return (
    <>
      {editing ? (
        <Select value={code ?? NO_ITEM} onValueChange={(value) => onChange(value === NO_ITEM ? null : value)}>
          <SelectTrigger className="w-full min-w-[140px]" aria-label={`Xero item for ${label}`}><SelectValue placeholder="Not set" /></SelectTrigger>
          <SelectContent>
            <SelectItem value={NO_ITEM}><span className="text-muted-foreground">Not set</span></SelectItem>
            <ItemOptions code={code} items={items} />
          </SelectContent>
        </Select>
      ) : (
        <span className={code ? "text-foreground" : "text-muted-foreground"}>{code || "Not set"}</span>
      )}
      <ItemNotListedNotice code={code} items={items} compact />
    </>
  )
}

/**
 * The items a picker offers. A chosen code the list does not hold is offered
 * too, as itself: a picker whose value is not among its options shows nothing,
 * which reads as "not set" for a code that is still stored or staged.
 */
function ItemOptions({ code, items }: { code: string | null | undefined; items: XeroItem[] }) {
  return (
    <>
      {items.map((item) => <SelectItem key={item.code} value={item.code}>{item.code} - {item.name}</SelectItem>)}
      {code && !items.some((item) => item.code === code) ? <SelectItem value={code}>{code}</SelectItem> : null}
    </>
  )
}

/**
 * Says, beside its field, that the chosen item code is not in the Xero item
 * list: an item deleted or re-coded in Xero is otherwise only a bare code, and
 * a refresh pressed part-way through an edit keeps the officer's choice
 * instead of dropping it. The code is read as an account code is read against
 * the chart (`mappingCodeMissingFromChart`), and like the account row an empty
 * list (Xero not connected, or nothing read yet) says nothing. `compact` is
 * the wording for a table cell.
 */
function ItemNotListedNotice({ code, items, compact = false }: { code: string | null | undefined; items: XeroItem[]; compact?: boolean }) {
  if (items.length === 0 || !mappingCodeMissingFromChart(code, items)) return null
  return (
    <p className="mt-1 text-xs text-warning-11">
      {compact
        ? "Not in the Xero item list."
        : "This code is not in the list of items read from the connected Xero organisation: the item may have been deleted, given a new code, or no longer marked as sold. Choose another item here, or refresh the Xero reference data if the item is new."}
    </p>
  )
}
