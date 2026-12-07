"use client"

import Link from "next/link"
import { adminHref } from "@/lib/admin-hubs"
import { useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Separator } from "@/components/ui/separator"
import { useActionAttention } from "@/hooks/use-scroll-to-feedback"
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access"
import { saveRefusalFromBody, useSectionEditState } from "@/hooks/use-section-edit-state"
import { ApiRefusalError, wordedForbiddenRefusal } from "@/lib/api-error-message"
import {
  AdminViewOnlySectionBanner,
  ViewOnlyActionButton,
} from "@/components/admin/view-only-action"
import { fetchJson, XeroRequestError } from "./api"
import { useAutoLoadOncePerOpening } from "./use-auto-load-once-per-opening"
import {
  allHutFeeCellKeys,
  filterHutFeeRateTypes,
  hiddenHutFeeClearCount,
  hutFeeCellsForType,
  hutFeeMappingsForTypes,
  type HutFeeRateType,
} from "./hut-fee-grid"
import { FLAT_KEY, SEASON_TYPES, hutFeeCellKey } from "@/lib/xero-hut-fee-cell-key"
import { useClubTime } from "@/components/club-time-provider"
import {
  ACCOUNT_MAPPING_KEYS,
  MAPPING_DESCRIPTIONS,
  MAPPING_LABELS,
  mappingCodeMissingFromChart,
} from "@/lib/xero-account-mapping-keys"
import { AccountMappingRow } from "./account-mapping-row"
import { mappingsFormChanged, mappingsFormRequests, type MappingsForm } from "./mappings-form-changes"
import {
  CREDIT_ITEM_MAPPING_KEYS,
  formatReferenceCacheLabel,
  SectionCard,
  type ToggleSection,
} from "./shared"
import { xeroSectionId } from "./types"
import type {
  AccountMappings,
  CreditItemMappingKey,
  EntranceFeeMap,
  HutFeeMap,
  XeroAccount,
  XeroItem,
  XeroReferenceCacheMeta,
} from "./types"

type AccountsResponse = { accounts?: XeroAccount[]; cache?: XeroReferenceCacheMeta | null }
type ItemsResponse = { items?: XeroItem[]; cache?: XeroReferenceCacheMeta | null }
// The GET/PUT responses still carry the historical amountCents column on
// joining-fee rows; this panel is item-code-only since #1931 (amounts live in
// the JoiningFee schedule), so the amounts are stripped on load and never
// round-tripped in a PUT.
type ItemCodeResponse = {
  hutFees?: HutFeeMap
  entranceFees?: Record<string, { itemCode: string | null; amountCents?: number | null }>
}

function toItemCodeOnly(entranceFees: ItemCodeResponse["entranceFees"]): EntranceFeeMap {
  return Object.fromEntries(
    Object.entries(entranceFees ?? {}).map(([key, value]) => [key, { itemCode: value.itemCode ?? null }]),
  )
}
/** The Xero lists the pickers offer, each with when the app's copy was read. */
type XeroReferenceData = { accounts: AccountsResponse; items: ItemsResponse }

/**
 * Reads the Xero accounts and items the pickers offer: the app's stored copy,
 * or Xero itself when `forceRefresh` ("Refresh Xero reference data").
 */
async function readXeroReferenceData(forceRefresh: boolean): Promise<XeroReferenceData> {
  const refreshSuffix = forceRefresh ? "?refresh=1" : ""
  const [accounts, items] = await Promise.all([
    fetchJson<AccountsResponse>(`/api/admin/xero/chart-of-accounts${refreshSuffix}`, undefined, "Failed to load Xero accounts"),
    fetchJson<ItemsResponse>(`/api/admin/xero/items${refreshSuffix}`, undefined, "Failed to load Xero items"),
  ])
  return { accounts, items }
}

type MembershipTypesResponse = {
  membershipTypes?: Array<HutFeeRateType & { isActive: boolean }>
}
type AgeTierSettingsResponse = {
  settings?: Array<{ tier: string; label: string; sortOrder: number }>
}

// Bookable age tiers shown as grid columns when the age-tier settings fetch
// yields nothing (mirrors the /admin/seasons editor fallback).
const FALLBACK_AGE_TIERS = [
  { tier: "INFANT", label: "Infant" },
  { tier: "CHILD", label: "Child" },
  { tier: "YOUTH", label: "Youth" },
  { tier: "ADULT", label: "Adult" },
]

const LOAD_FALLBACK = "Failed to load account mappings"
const REFRESH_FALLBACK = "Failed to refresh the Xero reference data"
const SAVE_FALLBACK = "Failed to save mappings"

/**
 * A failed request as the sentence the section shows. `fetchJson` words every
 * failure itself — the route's own sentence, the network sentence, or the
 * fallback it was given — so its message is shown as it is.
 */
function xeroRefusal(err: unknown, fallback: string): ApiRefusalError {
  return new ApiRefusalError(err instanceof Error ? err.message : fallback)
}

/**
 * A failed save as the error the section's `save` throws. A reply the route
 * sent is read by the shared rule (`saveRefusalFromBody`), so a 403 keeps a
 * worded refusal and a bare one becomes the shared permission refusal. Its
 * fallback is `fetchJson`'s own wording of that reply, which keeps the account
 * route's worded 503 (Xero could not be asked, #5235) on screen. A request
 * that got no reply keeps `fetchJson`'s network sentence.
 */
function saveRefusal(err: unknown, fallback: string): Error {
  return err instanceof XeroRequestError
    ? saveRefusalFromBody(err.status, err.body, err.message)
    : xeroRefusal(err, fallback)
}

/**
 * What a save says when the account route saved and the item-code route then
 * failed: which half is stored, which is not, and the route's own reason.
 */
function itemCodesNotSavedMessage(reason: string): string {
  return `The account mappings and credit-note items were saved, but the hut-fee and joining-fee items were not. ${reason}`
}

/**
 * The reason given when the account route saved and the item-code route then
 * answered a bare 403. The shared refusal opens "This change was not saved",
 * which would contradict the half that did save.
 */
const ITEM_CODES_FORBIDDEN_REASON =
  "Your admin role does not have permission to save those items. Refresh the page to see the latest permissions."

/** Why the item-code route refused, for the sentence that says the accounts did save. */
function itemCodesRefusalReason(err: unknown): string {
  if (err instanceof XeroRequestError && err.status === 403) {
    return wordedForbiddenRefusal(err.body)?.message ?? ITEM_CODES_FORBIDDEN_REASON
  }
  return saveRefusal(err, SAVE_FALLBACK).message
}

export function MappingsPanel({
  connected,
  open,
  onToggle,
  clubName,
}: {
  connected: boolean
  open: boolean
  onToggle: ToggleSection
  clubName: string
}) {
  // The reference-cache freshness stamps are real INSTANTS, read in the club's
  // persisted zone (CT-4, #2870; INV-CONFIG-002).
  const clubTime = useClubTime()
  const [chartOfAccounts, setChartOfAccounts] = useState<XeroAccount[]>([])
  const [xeroItems, setXeroItems] = useState<XeroItem[]>([])
  const [accountCacheMeta, setAccountCacheMeta] = useState<XeroReferenceCacheMeta | null>(null)
  const [itemCacheMeta, setItemCacheMeta] = useState<XeroReferenceCacheMeta | null>(null)
  const [refreshingReferenceData, setRefreshingReferenceData] = useState(false)
  // #5235 review: a refused save about one mapping is shown on that row too.
  // It stands while the row still holds the code that was refused.
  const [rowRefusal, setRowRefusal] = useState<{ key: string; code: string | null; message: string } | null>(null)
  // Grid dimensions (#1930, E4): rows = rate-bearing membership types, columns
  // = age tiers (single FLAT cell for ageGroupsApply=false types).
  const [rateTypes, setRateTypes] = useState<HutFeeRateType[]>([])
  const [ageTiers, setAgeTiers] = useState<Array<{ tier: string; label: string }>>(FALLBACK_AGE_TIERS)
  const panelRef = useRef<HTMLDivElement>(null)
  const errorRef = useRef<HTMLParagraphElement>(null)
  // Xero account mappings gate on the finance area (write routes enforce
  // finance:edit); a finance:view admin sees them read-only (#1940).
  const canEdit = useAdminAreaEditAccess("finance")

  const showXeroReferenceData = ({ accounts, items }: XeroReferenceData) => {
    setChartOfAccounts(accounts.accounts ?? [])
    setAccountCacheMeta(accounts.cache ?? null)
    setXeroItems(items.items ?? [])
    setItemCacheMeta(items.cache ?? null)
  }

  // Reads the three saved parts the form edits, and keeps the reference data
  // (accounts, items, grid dimensions) the form is drawn from beside them.
  const loadMappings = async (options?: { forceRefresh?: boolean }): Promise<MappingsForm> => {
    try {
      const [mappings, referenceData, itemCodes, membershipTypes, ageTierSettings] = await Promise.all([
        fetchJson<AccountMappings>("/api/admin/xero/account-mappings", undefined, LOAD_FALLBACK),
        readXeroReferenceData(options?.forceRefresh ?? false),
        fetchJson<ItemCodeResponse>("/api/admin/xero/item-code-mappings", undefined, "Failed to load item code mappings"),
        fetchJson<MembershipTypesResponse>("/api/admin/membership-types", undefined, "Failed to load membership types"),
        fetchJson<AgeTierSettingsResponse>("/api/admin/age-tier-settings", undefined, "Failed to load age tiers"),
      ])
      showXeroReferenceData(referenceData)
      const currentTypes = filterHutFeeRateTypes(membershipTypes.membershipTypes ?? [])
      setRateTypes(currentTypes)
      const bookableTierSettings = (ageTierSettings.settings ?? []).filter(
        // NOT_APPLICABLE is the organisation/school classification — never a
        // hut-fee item-code column (#1440).
        (setting) => setting.tier !== "NOT_APPLICABLE",
      )
      if (bookableTierSettings.length > 0) {
        setAgeTiers(
          [...bookableTierSettings]
            .sort((a, b) => a.sortOrder - b.sortOrder)
            .map(({ tier, label }) => ({ tier, label })),
        )
      }
      return {
        accounts: mappings,
        // Only cells the grid shows are kept, so a save sends back nothing else (#5628).
        hutFees: hutFeeMappingsForTypes(itemCodes.hutFees, currentTypes),
        joiningFees: toItemCodeOnly(itemCodes.entranceFees),
      }
    } catch (err) {
      throw xeroRefusal(err, LOAD_FALLBACK)
    }
  }

  const section = useSectionEditState<MappingsForm>({
    // Loaded only once the section is open and Xero is connected (#5203),
    // below, and again by "Refresh Xero reference data".
    loadOnMount: false,
    load: () => loadMappings(),
    loadErrorFallback: LOAD_FALLBACK,
    // Save is dirty-gated (#5735) on the bodies the save sends (#5752): an
    // unchanged form has nothing to send, and a save sends only the route
    // whose part changed.
    isDirty: (draft, saved) => mappingsFormChanged(saved, draft),
    save: async (draft, saved) => {
      setRowRefusal(null)
      const requests = mappingsFormRequests(saved ?? draft, draft)
      // Set once the account route has answered, so a failure after it can
      // say that part did save.
      let accountsSaved = false
      try {
        let { accounts, hutFees, joiningFees } = draft
        if (requests.accounts) {
          accounts = await fetchJson<AccountMappings>(
            "/api/admin/xero/account-mappings",
            { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(requests.accounts) },
            SAVE_FALLBACK,
          )
          // Stored at once, so after a failure below only the item codes stay
          // dirty and a retry resends them alone.
          section.reseed({ accounts })
          accountsSaved = true
        }
        if (requests.itemCodes) {
          const savedItemCodes = await fetchJson<ItemCodeResponse>(
            "/api/admin/xero/item-code-mappings",
            { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(requests.itemCodes) },
            "Failed to save item code mappings",
          )
          hutFees = hutFeeMappingsForTypes(savedItemCodes.hutFees, rateTypes)
          joiningFees = toItemCodeOnly(savedItemCodes.entranceFees)
        }
        return { accounts, hutFees, joiningFees }
      } catch (err) {
        const refusedKey = err instanceof XeroRequestError ? (err.body as { key?: unknown } | null)?.key : undefined
        if (typeof refusedKey === "string") {
          const refusedCode = draft.accounts[refusedKey as keyof AccountMappings]?.code ?? null
          setRowRefusal({ key: refusedKey, code: refusedCode, message: err instanceof Error ? err.message : "" })
        }
        // The account route goes first, so a failure after it answered is the
        // item-code route's: the officer is told which half is already saved.
        throw accountsSaved
          ? new ApiRefusalError(itemCodesNotSavedMessage(itemCodesRefusalReason(err)))
          : saveRefusal(err, SAVE_FALLBACK)
      }
    },
    successMessage: "Account mappings saved.",
    saveErrorFallback: SAVE_FALLBACK,
  })
  const form = section.draft

  // Auto-load once per opening: a failed load stays shown until the admin
  // presses Refresh, instead of re-firing each time `loading` settles (#5203).
  useAutoLoadOncePerOpening({
    active: connected && open,
    needed: !form,
    busy: section.loading,
    load: section.reload,
  })

  // The saved message clears itself after a few seconds.
  const { success, setSuccess } = section
  useEffect(() => {
    if (!success) return
    const timer = window.setTimeout(() => setSuccess(""), 3000)
    return () => window.clearTimeout(timer)
  }, [success, setSuccess])

  // Failure wins, success positions at the top, and neither runs for a
  // passive re-render — the shared action-attention rule (#2934).
  useActionAttention({
    error: section.error,
    errorTarget: errorRef,
    success,
    successTarget: panelRef,
  })

  // Refresh asks Xero for its accounts and items again. With the editor closed
  // it re-reads the saved parts beside them. With it open it renews those two
  // lists and nothing else (#5753): the officer's unsaved edits, and the saved
  // copy they are compared with, stay exactly as they are. A choice the new
  // lists no longer hold stays chosen, and its own field says so.
  const refreshReferenceData = async () => {
    setRefreshingReferenceData(true)
    try {
      if (!section.editing) {
        await section.reload(() => loadMappings({ forceRefresh: true }))
        return
      }
      // Both messages are cleared first, as `reload` clears them.
      section.setError("")
      section.setSuccess("")
      try {
        showXeroReferenceData(await readXeroReferenceData(true))
      } catch (err) {
        section.setError(xeroRefusal(err, REFRESH_FALLBACK).message)
      }
    } finally {
      setRefreshingReferenceData(false)
    }
  }

  // Each part of the form is edited through the one draft.
  const editPart = <K extends keyof MappingsForm>(part: K) =>
    (update: (current: MappingsForm[K]) => MappingsForm[K]) =>
      section.setDraft((current) => ({ ...current, [part]: update(current[part]) }))

  const cancelEditing = () => {
    section.cancelEditing()
    setRowRefusal(null)
    // With nothing saved yet the only error on screen is the failed opening
    // load, and nothing re-asserts it now that the load no longer loops; keep
    // it shown until the admin retries (#5203).
    if (section.saved) section.setError("")
  }

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before its
    content appears; a region injected already-populated is silently dropped by
    some screen-reader/browser pairings. It sits OUTSIDE the `SectionCard` — and
    so outside both the `space-y-*` stack and the card's collapsed/expanded
    gate — because `SectionCard` renders its children only while it is open,
    which would otherwise mount the region already-populated.
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEdit} className="mb-6">
      Your admin role can view the Xero account mappings but cannot change
      them. Finance edit access is required.
    </AdminViewOnlySectionBanner>
  )

  return (
    <div>
      {viewOnlyBanner}
    <SectionCard
      id={xeroSectionId("mappings")}
      title="Account Mappings"
      description={`Map ${clubName} booking transactions to Xero accounts and items.`}
      open={open}
      onToggle={(nextOpen) => onToggle("mappings", nextOpen)}
      regionProps={section.sectionRegionProps}
      titleProps={section.titleProps}
    >
      {section.loading ? (
        <p className="text-sm text-muted-foreground">Loading accounts...</p>
      ) : (
        <div ref={panelRef} className="space-y-4">
          {section.error ? (
            <p
              ref={errorRef}
              role="alert"
              tabIndex={-1}
              className="scroll-mt-20 text-sm text-danger focus:outline-none"
            >
              {section.error}
            </p>
          ) : null}
          {success ? <p className="text-sm text-success">{success}</p> : null}
          <div className="flex flex-col gap-2 rounded-md border border-border bg-muted p-3 text-xs text-muted-foreground md:flex-row md:items-center md:justify-between">
            <div className="space-y-1">
              <p>{formatReferenceCacheLabel(clubTime, "Accounts", accountCacheMeta)}</p>
              <p>{formatReferenceCacheLabel(clubTime, "Items", itemCacheMeta)}</p>
            </div>
            <Button type="button" variant="outline" size="sm" onClick={() => void refreshReferenceData()} disabled={section.loading || refreshingReferenceData}>
              {refreshingReferenceData ? "Refreshing..." : "Refresh Xero reference data"}
            </Button>
          </div>
          <h3 className="text-sm font-semibold text-foreground">Account Code Mappings</h3>
          {form ? ACCOUNT_MAPPING_KEYS.map((key) => (
            <AccountMappingRow
              key={key}
              mappingKey={key}
              mappings={form.accounts}
              setMappings={editPart("accounts")}
              accounts={chartOfAccounts}
              isEditingMappings={section.editing}
              refusal={
                rowRefusal?.key === key && (form.accounts[key]?.code ?? null) === rowRefusal.code ? rowRefusal.message : null
              }
            />
          )) : null}
          <Separator />
          <h3 className="text-sm font-semibold text-foreground">Credit Note Item Codes</h3>
          <p className="text-xs text-muted-foreground">Xero Items for credit note line items. When set, Xero can apply the item configuration while the mapped account remains available for reporting.</p>
          {form ? CREDIT_ITEM_MAPPING_KEYS.map((key) => (
            <CreditItemRow key={key} mappingKey={key} mappings={form.accounts} setMappings={editPart("accounts")} items={xeroItems} isEditingMappings={section.editing} />
          )) : null}
          <Separator />
          <HutFeeTable
            isEditingMappings={section.editing}
            items={xeroItems}
            codes={form?.hutFees ?? {}}
            savedCodes={section.saved?.hutFees ?? {}}
            setCodes={editPart("hutFees")}
            rateTypes={rateTypes}
            ageTiers={ageTiers}
          />
          <Separator />
          <EntranceFeeTable isEditingMappings={section.editing} items={xeroItems} codes={form?.joiningFees ?? {}} setCodes={editPart("joiningFees")} />
          <div className="flex gap-2 pt-2">
            {section.editing ? (
              <>
                <Button onClick={() => void section.save()} disabled={section.saving || !section.dirty}>{section.saving ? "Saving..." : "Save Changes"}</Button>
                <Button variant="outline" onClick={cancelEditing} disabled={section.saving}>Cancel</Button>
              </>
            ) : (
              <ViewOnlyActionButton canEdit={canEdit} describeReason={false} variant="outline" onClick={section.startEditing} {...section.editTriggerProps}>Edit Mappings</ViewOnlyActionButton>
            )}
          </div>
        </div>
      )}
    </SectionCard>
    </div>
  )
}

function CreditItemRow({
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
          <Select value={currentItemCode ?? "__none__"} onValueChange={(value) => setMappings((prev) => ({ ...prev, [mappingKey]: { ...prev[mappingKey], itemCode: value === "__none__" ? null : value } }))}>
            <SelectTrigger aria-label={`${MAPPING_LABELS[mappingKey]} item`}><SelectValue placeholder="Select item..." /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__"><span className="text-muted-foreground">Not configured</span></SelectItem>
              {items.map((item) => <SelectItem key={item.code} value={item.code}>{item.code} - {item.name}</SelectItem>)}
              <UnofferedItemOption code={currentItemCode} items={items} />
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

function HutFeeTable({
  isEditingMappings,
  items,
  codes,
  savedCodes,
  setCodes,
  rateTypes,
  ageTiers,
}: {
  isEditingMappings: boolean
  items: XeroItem[]
  codes: HutFeeMap
  savedCodes: HutFeeMap
  setCodes: (update: (prev: HutFeeMap) => HutFeeMap) => void
  rateTypes: HutFeeRateType[]
  ageTiers: Array<{ tier: string; label: string }>
}) {
  const tierValues = ageTiers.map((t) => t.tier)
  const hiddenClears = isEditingMappings ? hiddenHutFeeClearCount(savedCodes, codes, rateTypes, tierValues) : 0
  const renderCell = (mapKey: string, label: string) => {
    const currentCode = codes[mapKey]?.itemCode ?? null
    const matchedItem = items.find((item) => item.code === currentCode)
    return (
      <>
        {isEditingMappings ? (
          <ItemSelect currentCode={currentCode} items={items} label={label} onChange={(value) => setCodes((prev) => updateHutFeeMap(prev, mapKey, value))} />
        ) : (
          <span className={currentCode ? "text-foreground" : "text-muted-foreground"}>{matchedItem?.code ?? currentCode ?? "Not set"}</span>
        )}
        <ItemNotListedNotice code={currentCode} items={items} compact />
      </>
    )
  }
  return (
    <>
      <h3 className="text-sm font-semibold text-foreground">Hut Fee Item Codes</h3>
      <p className="text-xs text-muted-foreground">
        Map each membership type, season, and age group to a Xero Item. Types
        without age groups have a single flat (all ages) cell. Only rate-bearing
        membership types are listed — types that price from the non-member rate
        follow the Non-Member row.
      </p>
      {isEditingMappings ? (
        <div className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => {
            // The first item IS the "there is anything to copy" check (#2801).
            const [firstItem] = items
            if (!firstItem) return
            // Merged, not replaced: a saved cell the grid has no column for
            // is not cleared by a copy (#5707).
            const filled: HutFeeMap = {}
            for (const key of allHutFeeCellKeys(rateTypes, tierValues)) filled[key] = { itemCode: firstItem.code }
            setCodes((prev) => ({ ...prev, ...filled }))
          }}>Copy first item to all</Button>
          <Button variant="outline" size="sm" onClick={() => setCodes(() => ({}))}>Clear all</Button>
        </div>
      ) : null}
      {hiddenClears > 0 ? (
        <p className="text-xs text-muted-foreground">
          Saving will also remove {hiddenClears} stored item {hiddenClears === 1 ? "code" : "codes"} this grid has no column for.
        </p>
      ) : null}
      {rateTypes.length === 0 ? (
        <p className="text-sm text-muted-foreground">No rate-bearing membership types found. Configure membership types first.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-sm">
            <thead>
              <tr>
                {["Membership Type", "Season", ...ageTiers.map((t) => t.label)].map((heading) => (
                  <th key={heading} className="border-b p-2 text-left font-medium text-muted-foreground">{heading}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rateTypes.flatMap((type) =>
                SEASON_TYPES.map((season, seasonIndex) => (
                  <tr key={`${type.id}_${season}`} className="border-b last:border-0">
                    {seasonIndex === 0 ? (
                      <td className="p-2 align-top font-medium text-foreground" rowSpan={SEASON_TYPES.length}>
                        {type.name}
                        {!type.ageGroupsApply ? <span className="block text-xs font-normal text-muted-foreground">Flat rate (all ages)</span> : null}
                      </td>
                    ) : null}
                    <td className="p-2 text-muted-foreground">{season === "WINTER" ? "Winter" : "Summer"}</td>
                    {hutFeeCellsForType(type, tierValues).map((cell) => (
                      <td
                        key={cell}
                        className="p-2"
                        colSpan={cell === FLAT_KEY ? ageTiers.length : 1}
                      >
                        {renderCell(
                          hutFeeCellKey(type.id, season, cell),
                          `${type.name}, ${season === "WINTER" ? "Winter" : "Summer"}, ${
                            cell === FLAT_KEY
                              ? "all ages"
                              : ageTiers.find((t) => t.tier === cell)?.label ?? cell
                          }`,
                        )}
                      </td>
                    ))}
                  </tr>
                )),
              )}
            </tbody>
          </table>
        </div>
      )}
    </>
  )
}

// Item-code-only since #1931 (E5): joining-fee AMOUNTS live in the JoiningFee
// schedule (fee configuration page) — the amountCents column on these mapping
// rows is no longer read at runtime, so an editable amount here would accept a
// change that silently has no effect (the wrong-fee trap).
function EntranceFeeTable({ isEditingMappings, items, codes, setCodes }: { isEditingMappings: boolean; items: XeroItem[]; codes: EntranceFeeMap; setCodes: (update: (prev: EntranceFeeMap) => EntranceFeeMap) => void }) {
  return (
    <>
      <h3 className="text-sm font-semibold text-foreground">Joining Fee Categories</h3>
      <p className="text-xs text-muted-foreground">
        Map each joining fee category to a Xero Item. Joining fee <strong>amounts</strong> are
        not configured here — they are managed per membership type on the{" "}
        <Link href={adminHref("fees")} className="underline underline-offset-2">fee configuration</Link> page.
      </p>
      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead><tr>{["Category", "Xero Item"].map((heading) => <th key={heading} className="border-b p-2 text-left font-medium text-muted-foreground">{heading}</th>)}</tr></thead>
          <tbody>
            {([{ key: "ADULT", label: "Adult" }, { key: "YOUTH", label: "Youth" }, { key: "CHILD", label: "Child" }, { key: "FAMILY", label: "Family" }] as const).map(({ key, label }) => {
              const currentCode = codes[key]?.itemCode ?? null
              const matchedItem = items.find((item) => item.code === currentCode)
              return (
                <tr key={key} className="border-b last:border-0">
                  <td className="p-2 font-medium text-foreground">{label}</td>
                  <td className="p-2">
                    {isEditingMappings ? <ItemSelect currentCode={currentCode} items={items} label={`${label} joining fee`} onChange={(value) => setCodes((prev) => updateEntranceItem(prev, key, value))} /> : <span className={currentCode ? "text-foreground" : "text-muted-foreground"}>{matchedItem ? matchedItem.code : currentCode || "Not set"}</span>}
                    <ItemNotListedNotice code={currentCode} items={items} compact />
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </>
  )
}

// `label` names the table cell the select sits in (row and column), because a
// cell's headers are not a select's accessible name (#4466, axe button-name).
function ItemSelect({ currentCode, items, onChange, label }: { currentCode: string | null; items: XeroItem[]; onChange: (value: string) => void; label: string }) {
  return (
    <Select value={currentCode ?? "__none__"} onValueChange={onChange}>
      <SelectTrigger className="w-full min-w-[140px]" aria-label={`Xero item for ${label}`}><SelectValue placeholder="Not set" /></SelectTrigger>
      <SelectContent>
        <SelectItem value="__none__"><span className="text-muted-foreground">Not set</span></SelectItem>
        {items.map((item) => <SelectItem key={item.code} value={item.code}>{item.code} - {item.name}</SelectItem>)}
        <UnofferedItemOption code={currentCode} items={items} />
      </SelectContent>
    </Select>
  )
}

// The chosen code as an option of its own when the Xero item list does not
// hold it (#5753): a picker whose value is not among its options shows
// nothing, which reads as "not set" for a code that is still stored or staged.
function UnofferedItemOption({ code, items }: { code: string | null | undefined; items: XeroItem[] }) {
  if (!code || items.some((item) => item.code === code)) return null
  return <SelectItem value={code}>{code}</SelectItem>
}

/**
 * Says, beside its field, that the chosen item code is not in the Xero item
 * list (#5753): an item deleted or re-coded in Xero is otherwise only a bare
 * code, and a refresh pressed part-way through an edit keeps the officer's
 * choice instead of dropping it. Read as an account code is read against the
 * chart (`mappingCodeMissingFromChart`), and like the account row an empty
 * list (Xero not connected, or nothing read yet) says nothing. `compact` is
 * the wording for a grid cell.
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

// "Not set" drops the cell from the grid; the save names it as cleared
// (`hutFeeSaveBody`, #5707).
function updateHutFeeMap(prev: HutFeeMap, mapKey: string, value: string): HutFeeMap {
  const next = { ...prev }
  if (value === "__none__") delete next[mapKey]
  else next[mapKey] = { itemCode: value }
  return next
}

function updateEntranceItem(prev: EntranceFeeMap, key: string, value: string): EntranceFeeMap {
  const next = { ...prev }
  if (value === "__none__") {
    if (next[key]) next[key] = { itemCode: null }
  } else {
    next[key] = { itemCode: value }
  }
  return next
}
