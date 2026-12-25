"use client"

import { WebhookHealthPanel } from "./_components/webhook-health-panel"
import { useEffect, useRef, useState } from "react"
import Link from "next/link"
import { usePathname, useSearchParams } from "next/navigation"
import { adminHref, servedAdminPathname } from "@/lib/admin-hubs"
import { useClubIdentity } from "@/components/club-identity-provider"
import { buildPathWithSearch } from "@/lib/internal-return-path"
import {
  ConnectionStatusPanel,
  ContactSyncPanel,
  ErasedMemberContactsPanel,
  GoToXeroButton,
  HealthAndDiagnosticsPanels,
  InboundEventsPanel,
  MembershipSyncPanel,
  MissingContactsPanel,
  OperationsPanel,
  StripePostingsCard,
  SyncResultsPanel,
  TaxCategoryMappingCard,
  UsagePanel,
  XeroTaxOverridePauseCard,
  xeroLinkState,
} from "./_components/panels"
import { FocusedActionError } from "@/components/focused-action-error"
import { Message } from "./_components/message"
import { WebhookAmberBadge } from "./_components/webhook-amber-badge"
import { SkippedOperations } from "./_components/skipped-operations"
import { SECTION_DEFAULTS, type SectionKey, type SkippedOperation, type SyncResult } from "./_components/types"
import { useXeroConnection } from "./_hooks/use-xero-connection"
import { useXeroOrgShortCode } from "@/hooks/use-xero-org-short-code"

export default function XeroPage() {
  const club = useClubIdentity()
  // The URL this page is served at, the same on the server and in the browser
  // once Xero moves under Finance (C3 #4800); links and replace() targets use it.
  const pathname = servedAdminPathname(usePathname())
  const searchParams = useSearchParams()
  const currentXeroPath = buildPathWithSearch(pathname, searchParams.toString())
  const {
    status,
    loading,
    error,
    setError,
    disconnectError,
    disconnectAttention,
    connectSuccess,
    setConnectSuccess,
    sectionOpen,
    setSectionState,
    scrollToSection,
    handleConnect,
    handleDisconnect,
  } = useXeroConnection()
  const [syncing, setSyncing] = useState<string | null>(null)
  const [syncResult, setSyncResult] = useState<SyncResult | null>(null)
  const [operationMessage, setOperationMessage] = useState("")
  const [skippedOperations, setSkippedOperations] = useState<SkippedOperation[]>([])
  const [diagnosticsRefreshToken, setDiagnosticsRefreshToken] = useState(0)
  const [operationsRefreshToken, setOperationsRefreshToken] = useState(0)
  const [usageRefreshToken, setUsageRefreshToken] = useState(0)

  const connected = status?.connected === true
  // Org short code for the "Go to Xero" deep links. Only read once connected,
  // and served from the server-side org cache, so a cold cache costs at most
  // one live getOrganisations call per server process per 12 hours (a minute
  // while that read is failing) and every later page load costs none (#2261).
  const { shortCode: orgShortCode, loading: orgShortCodeLoading } =
    useXeroOrgShortCode(connected)
  const refreshDiagnostics = () => setDiagnosticsRefreshToken((value) => value + 1)
  const refreshOperations = () => setOperationsRefreshToken((value) => value + 1)
  // An action that reports here clears the message first, and the skipped list goes with it.
  const publishMessage = (message: string, skipped: SkippedOperation[] = []) => {
    setOperationMessage(message)
    setSkippedOperations(skipped)
    if (message) setUsageRefreshToken((value) => value + 1)
  }
  // The contact and membership syncs report in a panel of their own, so starting one clears the message here.
  const startSyncing = (sync: string | null) => {
    if (sync) publishMessage("")
    setSyncing(sync)
  }

  // A `?section=` link (Stuck States, #5234) opens that section and scrolls to
  // it. The sections render only after the status read, so the reveal waits
  // for it, and runs once per requested section so later renders leave the
  // operator's scroll position alone.
  const requestedSection = searchParams.get("section")
  const revealedSectionRef = useRef<string | null>(null)
  useEffect(() => {
    if (loading || !requestedSection || !(requestedSection in SECTION_DEFAULTS)) return
    if (revealedSectionRef.current === requestedSection) return
    revealedSectionRef.current = requestedSection
    scrollToSection(requestedSection as SectionKey)
  }, [loading, requestedSection, scrollToSection])

  if (loading) {
    return (
      <div className="p-6">
        <h1 className="mb-4 text-2xl font-bold">Xero Sync</h1>
        <p className="text-muted-foreground">Loading...</p>
      </div>
    )
  }

  return (
    <div className="max-w-6xl p-6">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-2xl font-bold">Xero Sync</h1>
        <GoToXeroButton
          state={xeroLinkState(status)}
          shortCode={orgShortCode}
          shortCodeLoading={orgShortCodeLoading}
        />
      </div>
      <p className="mb-2 text-muted-foreground">
        Monitor the Xero connection, run contact and membership syncs, and review operations and usage.
      </p>
      <p className="mb-6 text-sm">
        Account mappings and initial setup live on the{" "}
        <Link
          href={adminHref("xero-setup")}
          className="font-medium text-foreground underline decoration-brand-gold/70 decoration-2 underline-offset-4"
        >
          Xero Setup
        </Link>{" "}
        page.
      </p>

      {error && <Message tone="error" message={error} onDismiss={() => setError("")} />}
      <FocusedActionError id="xero-disconnect-error" error={disconnectError} attentionKey={disconnectAttention} className="mb-4" />
      {operationMessage && (
        <Message tone="success" message={operationMessage} onDismiss={() => publishMessage("")}>
          <SkippedOperations operations={skippedOperations} />
        </Message>
      )}
      {connectSuccess && <Message tone="success" message="Xero connected successfully!" onDismiss={() => setConnectSuccess(false)} />}

      <WebhookAmberBadge connected={connected} />
      <WebhookHealthPanel />

      <ConnectionStatusPanel status={status} onConnect={handleConnect} onDisconnect={handleDisconnect} />

      {/* The club's GST history moved to its own Finance page (ALP-757); Xero renders from it. */}
      <p className="mb-6 text-sm">
        The club&apos;s GST registration, rate and Xero tax code for each period are on the{" "}
        <Link
          href={adminHref("gst")}
          className="font-medium text-foreground underline decoration-brand-gold/70 decoration-2 underline-offset-4"
        >
          GST
        </Link>{" "}
        page.
      </p>
      {/* #5208: read from local state, so shown connected or not, beside the treatment it carries. */}
      <XeroTaxOverridePauseCard />

      {connected && (
        <>
          {/* The club's tax categories mapped to this Xero organisation's rates (#5209); only meaningful once connected. */}
          <TaxCategoryMappingCard />
          {/* Stripe's fees and payouts posted to Xero (#4997): the start date, the supplier contact and the preview. */}
          <StripePostingsCard />
          <HealthAndDiagnosticsPanels
            connected={connected}
            shortCode={orgShortCode}
            currentXeroPath={currentXeroPath}
            healthOpen={sectionOpen.health}
            contactGroupMismatchesOpen={sectionOpen.contactGroupMismatches}
            contactLinkMismatchesOpen={sectionOpen.contactLinkMismatches}
            onToggle={setSectionState}
            onMessage={publishMessage}
            onRefreshOperations={refreshOperations}
            refreshToken={diagnosticsRefreshToken}
            scrollToSection={scrollToSection}
          />
          <OperationsPanel
            connected={connected}
            open={sectionOpen.operations}
            onToggle={setSectionState}
            onMessage={publishMessage}
            onRefreshDiagnostics={refreshDiagnostics}
            refreshToken={operationsRefreshToken}
          />
          <InboundEventsPanel
            connected={connected}
            open={sectionOpen.inbound}
            onToggle={setSectionState}
            onMessage={publishMessage}
            onRefreshOperations={refreshOperations}
            onRefreshDiagnostics={refreshDiagnostics}
            refreshToken={0}
          />
          <ContactSyncPanel
            connected={connected}
            currentXeroPath={currentXeroPath}
            open={sectionOpen.contactSync}
            onToggle={setSectionState}
            clubName={club.name}
            syncing={syncing}
            setSyncing={startSyncing}
            setSyncResult={setSyncResult}
            onMessage={publishMessage}
            onRefreshOperations={refreshOperations}
            onRefreshDiagnostics={refreshDiagnostics}
          />
          <MissingContactsPanel
            connected={connected}
            open={sectionOpen.missingContacts}
            onToggle={setSectionState}
            currentXeroPath={currentXeroPath}
            shortCode={orgShortCode}
            onMessage={publishMessage}
            onRefreshOperations={refreshOperations}
          />
          <ErasedMemberContactsPanel
            open={sectionOpen.erasedMemberContacts}
            onToggle={setSectionState}
            currentXeroPath={currentXeroPath}
            shortCode={orgShortCode}
          />
          <MembershipSyncPanel
            connected={connected}
            open={sectionOpen.membershipSync}
            onToggle={setSectionState}
            syncing={syncing}
            setSyncing={startSyncing}
            setSyncResult={setSyncResult}
            onRefreshDiagnostics={refreshDiagnostics}
            refreshToken={diagnosticsRefreshToken}
          />
          <SyncResultsPanel syncResult={syncResult} shortCode={orgShortCode} currentXeroPath={currentXeroPath} />
          <UsagePanel connected={connected} open={sectionOpen.usage} onToggle={setSectionState} refreshToken={usageRefreshToken} />
        </>
      )}
    </div>
  )
}
