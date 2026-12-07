"use client"

import { useId } from "react"
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select"
import {
  ACCOUNT_MAPPING_DEFAULTS,
  describeMappingAccountFilter,
  describeMappingOwnWhileUnset,
  describeMappingUnsetEntries,
  groupAccountsForMappingKey,
  isCodeExplicitlyConfigured,
  mappingCodeClassViolation,
  MAPPING_DESCRIPTIONS,
  MAPPING_LABELS,
  resolveAccountMappingSource,
  withIndefiniteArticle,
  type AccountMappingKey,
} from "@/lib/xero-account-mapping-keys"
import { codeNotInXeroList, NO_MAPPING_CODE } from "./mapping-code-lists"
import type { AccountMappings, XeroAccount } from "./types"

/** One account mapping on the Account Mapping screen: its label, its picker and its notices. */
export function AccountMappingRow({
  mappingKey,
  mappings,
  setMappings,
  accounts,
  isEditingMappings,
  refusal = null,
}: {
  mappingKey: AccountMappingKey
  mappings: AccountMappings
  setMappings: (update: (prev: AccountMappings) => AccountMappings) => void
  accounts: XeroAccount[]
  isEditingMappings: boolean
  /** The last save's refusal when it was about this mapping (#5235 review): shown here as well as at the top. */
  refusal?: string | null
}) {
  const accountNoun = describeMappingAccountFilter(mappingKey)
  // INV-INT-021: the offered accounts come from the registry's filter, so this
  // picker cannot offer a kind of account the key did not declare. A key that
  // accepts two classes (Hut Fee Refunds, #5235) gets a heading per class.
  const groups = groupAccountsForMappingKey(mappingKey, accounts)
  const offered = groups.flatMap((group) => group.accounts)
  const currentCode = mappings[mappingKey]?.code
  // Looked up in the WHOLE chart, not in the offered list. A code stored before
  // the save checked the kind of account (#5235), or while no chart was cached,
  // can still be the wrong kind, and a code shown as a bare number with no
  // name, in a picker whose current value is not among its options, is how such
  // a row goes unnoticed.
  const matchedAccount = accounts.find((account) => account.code === currentCode)
  const wrongKind = mappingCodeClassViolation(mappingKey, currentCode, accounts) !== null
  // #5235 review: the chart lists active accounts only, so a code it does not
  // list is archived, deleted, or newer than the chart. An empty chart (Xero
  // not connected, or nothing read yet) says nothing.
  const unlisted = codeNotInXeroList(currentCode, accounts)
  // Each notice shown is tied to the picker by `aria-describedby` (#5753), so
  // a screen reader reads it with the field and not only in passing.
  const noticeId = useId()
  const wrongKindId = `${noticeId}-wrong-kind`
  const unlistedId = `${noticeId}-unlisted`
  const describedBy = [wrongKind ? wrongKindId : null, unlisted ? unlistedId : null].filter(Boolean).join(" ") || undefined
  const currentIsOutsideFilter =
    currentCode != null &&
    currentCode !== "" &&
    !offered.some((account) => account.code === currentCode)
  // INV-INT-021: while a mapping with a registered fallback is unset, say so
  // here and name where its entries are going. Both halves come from the server's
  // own rules — `isCodeExplicitlyConfigured` is the one definition of a club
  // having CHOSEN a code, and `resolveAccountMappingSource` is the resolver the
  // runtime path uses — so the notice cannot claim a destination the server
  // would not pick. It is applied to the STAGED code rather than to a flag the
  // server sent, which is what makes the notice appear the moment an officer
  // clears a previously-configured mapping: a server flag would still say
  // "configured" and they would never be told that saving sends goodwill back
  // to the revenue account.
  const { sourceKey, usingFallback } = resolveAccountMappingSource(
    mappingKey,
    isCodeExplicitlyConfigured({ code: currentCode ?? null }),
  )
  // The RESOLVED fallback code, not the raw row. Where the fallback key has no
  // code of its own the entries go to the application default, and showing the
  // empty row would tell a treasurer that two mappings are unconfigured while
  // naming no account at all.
  const fallbackCode = usingFallback
    ? mappings[sourceKey]?.code ?? ACCOUNT_MAPPING_DEFAULTS[sourceKey] ?? null
    : null
  const fallbackAccount = accounts.find((account) => account.code === fallbackCode)
  const accountOption = (account: XeroAccount) => (
    <SelectItem key={account.code} value={account.code}>{account.code} - {account.name}</SelectItem>
  )
  return (
    <div className="grid grid-cols-3 items-start gap-4">
      <div>
        <p className="text-sm font-medium">{MAPPING_LABELS[mappingKey]}</p>
        <p className="text-xs text-muted-foreground">{MAPPING_DESCRIPTIONS[mappingKey]}</p>
      </div>
      <div className="col-span-2">
        {isEditingMappings ? (
          <Select value={currentCode ?? NO_MAPPING_CODE} onValueChange={(value) => setMappings((prev) => ({ ...prev, [mappingKey]: { ...prev[mappingKey], code: value === NO_MAPPING_CODE ? null : value } }))}>
            <SelectTrigger aria-label={`${MAPPING_LABELS[mappingKey]} account`} aria-describedby={describedBy}><SelectValue placeholder="Select account..." /></SelectTrigger>
            <SelectContent>
              <SelectItem value={NO_MAPPING_CODE}><span className="text-muted-foreground">Not configured (use default)</span></SelectItem>
              {groups.map((group) =>
                group.heading ? (
                  <SelectGroup key={group.accountClass}>
                    <SelectLabel>{group.heading}</SelectLabel>
                    {group.accounts.map(accountOption)}
                  </SelectGroup>
                ) : (
                  group.accounts.map(accountOption)
                ),
              )}
              {currentIsOutsideFilter ? (
                <SelectItem value={currentCode!}>
                  {matchedAccount ? `${matchedAccount.code} - ${matchedAccount.name}` : currentCode}{wrongKind ? ` (not ${withIndefiniteArticle(accountNoun)} account)` : ""}
                </SelectItem>
              ) : null}
              {offered.length === 0 ? <SelectItem value="__empty__" disabled>No {accountNoun} accounts found &mdash; check the chart of accounts is up to date</SelectItem> : null}
            </SelectContent>
          </Select>
        ) : (
          <p className="rounded-md border border-border bg-muted px-3 py-2 text-sm">{matchedAccount ? `${matchedAccount.code} - ${matchedAccount.name}` : currentCode || <span className="text-muted-foreground">{ACCOUNT_MAPPING_DEFAULTS[mappingKey] ? "Not configured (using default)" : "Not configured"}</span>}</p>
        )}
        {wrongKind ? (
          <p id={wrongKindId} className="mt-1 text-xs text-warning-11">
            This code is not {withIndefiniteArticle(accountNoun)} account in the connected Xero
            organisation. Entries keep posting to it until you choose another account here, so
            choose {withIndefiniteArticle(accountNoun)} account, or refresh the chart of
            accounts if it is simply out of date.
          </p>
        ) : null}
        {unlisted ? (
          <p id={unlistedId} className="mt-1 text-xs text-warning-11">
            This code is not an active account in the connected Xero organisation: it may have been
            archived or deleted. Choose an active account here, or refresh the chart of accounts if
            the account is new.
          </p>
        ) : null}
        {refusal ? (
          <p className="mt-1 text-xs text-danger" role="alert">
            {refusal}
          </p>
        ) : null}
        {!usingFallback &&
        !isCodeExplicitlyConfigured({ code: currentCode ?? null }) &&
        describeMappingOwnWhileUnset(mappingKey) ? (
          // `INV-INT-021`'s row prompt for a key with NO fallback (#3529): the
          // treasurer is told what happens without it, in the same place the
          // fallback notice would sit.
          <p className="mt-1 text-xs text-warning-11">
            Not set, so {describeMappingOwnWhileUnset(mappingKey)}. Choosing{" "}
            {withIndefiniteArticle(accountNoun)} account here records those payments from it; notes
            already in Xero are never changed.
          </p>
        ) : null}
        {usingFallback ? (
          <p className="mt-1 text-xs text-muted-foreground">
            Not set, so {describeMappingUnsetEntries(mappingKey)} keep posting to the{" "}
            <span className="font-medium">{MAPPING_LABELS[sourceKey]}</span> mapping
            {fallbackAccount ? ` (${fallbackAccount.code} - ${fallbackAccount.name})` : fallbackCode ? ` (${fallbackCode})` : ""}
            , exactly as they did before this setting existed. Choosing{" "}
            {withIndefiniteArticle(accountNoun)} account here changes where new entries post; entries
            already in Xero are never reclassified.
          </p>
        ) : null}
      </div>
    </div>
  )
}
