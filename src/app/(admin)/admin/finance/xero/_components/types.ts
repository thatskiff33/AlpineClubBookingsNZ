import type { AgeTier } from "@prisma/client"
import type { XeroAccount, XeroItem } from "@/lib/xero-admin-cache"
import type { XeroMappingWritableKey } from "@/lib/xero-account-mapping-keys"
import type { XeroReentryCause } from "@/lib/xero-token-store"
import type { ContactGroupResyncCounts } from "@/lib/xero-contact-group-mismatch-summary"
import type { ResolveInvoiceAsk } from "@/lib/xero-resolve-invoice-copy"

export interface XeroStatus {
  connected: boolean
  // A connection exists but its stored token set is unreadable or missing
  // (auth-secret change, #2079; made before #3454, #3806): reconnect required,
  // not "connected". Optional for older response shapes.
  needsReentry?: boolean
  /** Why it needs re-entry (#4456): only `tokens-unreadable` is fixed by a reconnect. */
  reentryCause?: XeroReentryCause
  tenantId: string | null
  tokenExpiresAt: string | null
}

/** Live connection-health probe result (#2105), returned by `/status?probe=1`. */
export type XeroTokenHealth =
  | "ok"
  | "reconnect_required"
  | "rate_limited"
  | "error"

export interface XeroConnectionProbe {
  tokenHealth: XeroTokenHealth
  checkedAt: string
  lastErrorMessage: string | null
  cached: boolean
}

export interface XeroReferenceCacheMeta {
  source: "memory" | "database" | "xero"
  lastRefreshedAt: string
  expiresAt: string
}

export type SectionKey =
  | "health"
  | "contactGroupMismatches"
  | "contactLinkMismatches"
  | "operations"
  | "inbound"
  | "contactSync"
  | "missingContacts"
  | "erasedMemberContacts"
  | "membershipSync"
  | "usage"
  | "mappings"
  | "setup"

/**
 * The DOM id of a section card on /admin/xero, minted here because two sides
 * depend on it agreeing: every panel writes it onto its `SectionCard`, and
 * `use-xero-connection.ts` reads it back with `getElementById` to reveal the
 * section a "go to section" link asked for. Retyped at each end, a renamed
 * section makes the reveal silently do nothing — there is no error, the page
 * simply does not move (`INV-SSOT-001`).
 */
export function xeroSectionId(section: SectionKey): string {
  return `xero-section-${section}`
}

export const SECTION_STORAGE_KEY = "admin-xero-section-state-v1"

export const SECTION_DEFAULTS: Record<SectionKey, boolean> = {
  health: true,
  contactGroupMismatches: false,
  contactLinkMismatches: false,
  operations: true,
  inbound: true,
  contactSync: true,
  // #2939: collapsed by default. It is a one-off migration task, not a thing an
  // operator does weekly, and its dry run reads the whole member table.
  missingContacts: false,
  // #3058: collapsed by default. On a healthy installation it is empty, and it
  // reports work that belongs in Xero rather than work to do here.
  erasedMemberContacts: false,
  membershipSync: true,
  usage: false,
  mappings: false,
  setup: false,
}

export interface SyncResult {
  total?: number
  matched?: number
  updated?: number
  checked?: number
  errors?: number
  errorDetails?: Array<{ member: string; error: string }>
  message?: string
  mode?: "incremental" | "backfill"
  created?: number
  createdAsDependent?: number
  createdMembers?: Array<{ name: string; email: string; xeroContactId: string; group: string }>
  createdDependents?: Array<{
    name: string
    email: string
    xeroContactId: string
    group: string
    parentMemberId: string
    parentName: string
  }>
  linkedExisting?: number
  linkedExistingDetails?: Array<{
    name: string
    email: string
    memberId: string
    xeroContactId: string
    group: string
  }>
  // #2108: membership-type import results.
  assignmentsCreated?: number
  keptExistingAssignments?: Array<{
    memberId: string
    name: string
    group: string
    existingMembershipTypeId: string
    attemptedMembershipTypeId: string
    existingMembershipTypeName: string | null
    attemptedMembershipTypeName: string | null
    sameType: boolean
  }>
  droppedDuplicates?: Array<{
    name: string
    xeroContactId: string
    group: string
    keptGroup: string
  }>
  // #2108 (L3): two different Xero contacts linking to the same member with
  // conflicting type mappings — the loser is reported here, not silently dropped.
  memberCollisions?: Array<{
    memberId: string
    name: string
    keptGroup: string
    keptMembershipTypeId: string | null
    droppedGroup: string
    droppedMembershipTypeId: string | null
  }>
  skippedExisting?: number
  skippedNoEmail?: number
  skippedNoEmailDetails?: Array<{ name: string; xeroContactId: string }>
  skippedArchived?: number
  skippedArchivedDetails?: Array<{
    name: string
    xeroContactId: string
    group: string
    reason?: string
  }>
  groupsProcessed?: string[]
  syncReport?: SyncReport
}

export interface SyncReport {
  created: Array<{ name: string; email: string; xeroContactId: string; group?: string }>
  updated: Array<{ name: string; memberId: string; xeroContactId: string; changes: string[] }>
  skippedNoChanges: number
  skippedNameMismatch: Array<{
    memberId: string
    memberName: string
    memberEmail: string
    xeroContactId: string
    xeroContactName: string
    xeroContactEmail: string | null
    reasons: string[]
  }>
  skippedNoEmail: Array<{ name: string; xeroContactId: string }>
  skippedOther: Array<{ name: string; xeroContactId?: string; reason: string }>
  errors: Array<{ name: string; xeroContactId?: string; error: string }>
  total: number
}

export interface ContactGroup {
  id: string
  name: string
  contactCount: number
}

// Import mode (#2108): mirrors the member-grouping vocabulary. "ageTiers" is
// today's behaviour (map each group to an age tier); "membershipTypes" maps to a
// membership type; "both" maps to a type and a bookable tier.
export type ImportMode = "ageTiers" | "membershipTypes" | "both"

export interface GroupMapping {
  groupId: string
  groupName: string
  ageTier: AgeTier | "SKIP"
  // #2108: set in "membershipTypes" / "both" modes.
  membershipTypeId?: string
}

// A single active membership type, as returned by GET /api/admin/membership-types
// (the subset the import UI needs).
export interface ImportMembershipTypeOption {
  id: string
  name: string
  isActive: boolean
  allowedAgeTiers: AgeTier[]
}

interface DuplicateContact {
  contactID: string
  name: string
  firstName?: string
  lastName?: string
  emailAddress: string
  hasInvoices: boolean
  invoiceCount: number
  contactStatus: string
  updatedDateUTC?: string
  xeroLink: string
  memberId?: string
  memberActive?: boolean
}

export interface DuplicateGroup {
  email: string
  contacts: DuplicateContact[]
  canCreateFamilyGroup: boolean
  eligibleMemberIds: string[]
  suggestedGroupName?: string
}

export interface DuplicateResult {
  duplicateGroups: DuplicateGroup[]
  totalContacts: number
  totalDuplicateEmails: number
  filteredByFamilyGroup: number
}

export interface ForceSyncMemberOption {
  id: string
  firstName: string
  lastName: string
  email: string
  active: boolean
  xeroContactId: string | null
}

export interface ForceSyncXeroContactOption {
  contactId: string
  name: string
  firstName: string | null
  lastName: string | null
  email: string | null
  isLinked: boolean
  linkedMemberId: string | null
  linkedMemberName: string | null
  existingMemberId: string | null
  existingMemberName: string | null
  canImportAsMember: boolean
  importBlockReason: string | null
}

export interface ForceSyncBookingOption {
  id: string
  memberName: string
  memberEmail: string
  checkIn: string
  checkOut: string
  status: string
  guestCount: number
  paymentId: string | null
  xeroInvoiceId: string | null
  canForceSyncInvoice: boolean
  forceSyncInvoiceReason: string | null
}

export interface XeroHealthSnapshot {
  unlinkedMembers: { count: number; href: string }
  failedOperations: { count: number; legacyCount: number }
  pendingOperations: { count: number }
  lastMembershipRefresh: { at: string | null; lastCronStatus: string | null; lastCronStartedAt: string | null }
  missingInvoices: { count: number }
  contactGroupMismatches: { count: number; resyncCount?: number; reviewByHandCount?: number; cacheReady: boolean } // #5234 split; optional while an older server answers
  contactLinkMismatches: { count: number; cacheReady: boolean }
  creditNotesSpentOutsideApp?: { count: number } // #4220; optional while an older server answers
  apiBudget: { status: "healthy" | "warning" | "critical" | "exhausted" | "unknown"; usagePercent: number | null; totalCalls: number | null; failedCalls: number | null }
}

interface MissingInvoiceBooking {
  bookingId: string
  paymentId: string
  memberId: string
  memberName: string
  memberEmail: string
  status: "PAID"
  checkIn: string
  checkOut: string
  createdAt: string
}

export interface MissingInvoicesResponse {
  count: number
  bookings: MissingInvoiceBooking[]
}

// Mode-driven member-grouping mismatch (E8, #1934). Mirrors
// MemberGroupingDiffEntry from src/lib/xero-member-grouping-resync.ts.
interface ContactGroupMismatch {
  memberId: string
  memberName: string
  memberEmail: string
  ageTier: AgeTier
  xeroContactId: string
  managedGroup: {
    id: string
    name: string | null
  } | null
  addGroupId: string | null
  /** #5476: the subscription-category group and its planned add; absent from an older server. */
  categoryGroup?: { id: string; name: string | null } | null
  categoryAddGroupId?: string | null
  removeGroupIds: string[]
}

// Summary returned by the POST resync-from-Xero branch of the mismatch
// endpoints (#1441).
interface ContactCacheResyncSummary {
  requestedContacts: number
  resyncedContacts: number
  removedContacts: number
  resyncedAt: string
}

// The group endpoint also says how many distinct contacts are flagged in all.
interface ContactGroupResyncSummary extends ContactGroupResyncCounts {
  resyncedAt: string
}

// Information-only residue: a member no rule matches who still sits in
// managed-universe group(s). Never written to by any sync path.
interface ContactGroupInformationalEntry {
  memberId: string
  memberName: string
  memberEmail: string
  ageTier: AgeTier
  xeroContactId: string
  unexpectedManagedGroupIds: string[]
  unexpectedManagedGroups?: Array<{ id: string; name: string | null }> // #5234; optional while an older server answers
}

export interface ContactGroupMismatchResponse {
  mode: "NONE" | "MEMBERSHIP_TYPE" | "MEMBERSHIP_TYPE_AND_AGE"
  cacheReady: boolean
  lastRefreshedAt: string | null
  activeRuleCount: number
  /** #5476: categories mapped to a Xero group; absent from an older server. */
  categoryGroupCount?: number
  membersConsidered: number
  mismatchCount: number
  addCount: number
  removeCount: number
  estimatedXeroCalls: number
  skippedNoContact: Array<{ memberId: string; memberName: string }>
  mismatches: ContactGroupMismatch[]
  informationalCount: number
  informational: ContactGroupInformationalEntry[]
  resync?: ContactGroupResyncSummary
}

interface ContactLinkMismatch {
  memberId: string
  memberName: string
  memberEmail: string
  active: boolean
  xeroContactId: string
  xeroContactName: string
  xeroContactEmail: string | null
  reasons: string[]
}

export interface ContactLinkMismatchResponse {
  cacheReady: boolean
  lastRefreshedAt: string | null
  count: number
  mismatches: ContactLinkMismatch[]
  resync?: ContactCacheResyncSummary
}

export interface XeroOperation {
  id: string
  direction: string
  entityType: string
  operationType: string
  localModel: string | null
  localId: string | null
  localUrl: string | null
  status: string
  idempotencyKey: string | null
  correlationKey: string | null
  attemptCount: number
  replayable: boolean
  lastErrorCode: string | null
  lastErrorMessage: string | null
  requestPayload: unknown
  responsePayload: unknown
  xeroObjectType: string | null
  xeroObjectId: string | null
  xeroObjectNumber: string | null
  xeroObjectUrl: string | null
  createdByMemberId: string | null
  startedAt: string | null
  completedAt: string | null
  manuallyResolvedAt: string | null
  manuallyResolvedReason: string | null
  manuallyResolvedById: string | null
  createdAt: string
  updatedAt: string
  supported: boolean
  reason: string | null
  /** #6010: a refund note a voided note holds back: it waits for an officer, not for a retry. */
  awaitsRefundNoteAnswer: boolean
  failureState: "ACTIVE" | "REPAIRED" | "SUPERSEDED" | null
  failureStateReason: string | null
  failureRootKey: string | null
  /** #3462: RUNNING past the staleness threshold - offers Mark failed. */
  staleRunning: boolean
  /** #4421: "Resolve by hand" asks for the number of the credit note made in Xero. */
  resolveAsksCreditNoteNumber: boolean
  /** #4421: the amount that note must be for, when it is asked. */
  resolveCreditNoteAmountCents: number | null
  /** ALP-1198: the note backs a member's account credit, not a refund. A row resolved without its number still asks. */
  resolveCreditNoteBacksCredit: boolean
  /** #4421: why Resolve will be refused, said before the officer types anything. */
  resolveRefusal: string | null
  /** ALP-1102: a failed card refund's reversal with no invoice on record: Resolve asks whether one was made for this much. Resolved rows ask too. */
  resolveReversalInvoiceAmountCents: number | null
  /** ALP-1160: every reversal invoice on record for this much was voided or deleted in Xero: the number of the one made since can be recorded, on finished rows too. */
  replaceReversalInvoiceAmountCents: number | null
  /** ALP-1102: an officer said none was made; its number can still be recorded. */
  reversalSaidNoneMade: boolean
  /** ALP-1160: the live invoice recorded in place of the voided one this row made. */
  reversalReplacedByInvoiceNumber: string | null
  /** ALP-1198, ALP-1295: the app has no record of this failed invoice: what Resolve asks about it. */
  resolveInvoiceAsk: ResolveInvoiceAsk | null
  /** ALP-1198: what that invoice must be for; null where that is what the booking is worth now. */
  resolveInvoiceAmountCents: number | null
  /** ALP-1295: Xero may have what an earlier send of this row made, whatever its latest error says. */
  mayBeInXero?: boolean
}

export interface XeroInboundEvent {
  id: string
  source: string
  eventCategory: string | null
  eventType: string
  resourceId: string | null
  eventCreatedAt: string | null
  correlationKey: string
  payload: unknown
  status: string
  errorMessage: string | null
  processedAt: string | null
  createdAt: string
  updatedAt: string
  xeroObjectUrl: string | null
  canReplay: boolean
}

interface XeroUsageBucket {
  label: string
  count: number
  successCount: number
  failureCount: number
}

interface XeroUsageFailure {
  id: string
  operation: string
  workflow: string | null
  resourceType: string
  rateLimitCategory: string | null
  statusCode: number | null
  errorMessage: string | null
  createdAt: string
}

export interface XeroUsageSummary {
  budget: {
    limit: number
    thresholds: Array<{
      fraction: number
      callCount: number
    }>
  }
  today: {
    usageDate: string
    totalCalls: number
    successfulCalls: number
    failedCalls: number
    dayRateLimitHits: number
    minuteRateLimitHits: number
    lastRateLimitCategory: string | null
    lastRateLimitAt: string | null
    usagePercent: number
    budgetStatus: "healthy" | "warning" | "critical" | "exhausted"
  }
  byOperation: XeroUsageBucket[]
  topWorkflows: XeroUsageBucket[]
  recentFailures: XeroUsageFailure[]
  lastDailyLimitEvent: XeroUsageFailure | null
}

export type MembershipSyncMode = "incremental" | "backfill"

type MappingValue = {
  code: string | null
  itemCode: string | null
}

// One row per writable mapping key, straight off the registry (#2717): the
// panel's shape can no longer drift from the set of keys the API accepts.
export type AccountMappings = Record<XeroMappingWritableKey, MappingValue>

export type HutFeeMap = Record<string, { itemCode: string }>
// The `hutFees` body of a save: a cell's item code, or `null` to delete the cell (#5707).
export type HutFeeSaveBody = Record<string, HutFeeMap[string] | null>
// Item-code-only since #1931 (E5): joining-fee amounts live in the JoiningFee
// schedule (fee-configuration page), not on Xero item-code mapping rows.
export type EntranceFeeMap = Record<string, { itemCode: string | null }>

// Anchored to the registry (#2717): a key renamed or removed there collapses to
// `never` here, and the picker's hand-ordered list below stops compiling —
// rather than quietly drifting from the set of keys the API accepts.
export type CreditItemMappingKey = Extract<
  XeroMappingWritableKey,
  "hutFeeRefundItem" | "membershipCancellationCredit" | "ageUpCredit"
>

export type { XeroAccount, XeroItem }

/** An operation Retry Active Failed did not queue, and why. The list is absent where nothing had failed. */
export type SkippedOperation = { id: string; reason: string }
