"use client";

import type { FamilyBillingMode } from "@prisma/client";
import type { SubscriptionBillingAgeUpAdjustment, SubscriptionBillingPreview } from "@/lib/membership-subscription-billing-types";
import { ageUpAdjustmentTotals } from "@/lib/membership-charge-calculation";
import { AgeUpAdjustmentsList } from "./age-up-adjustments-list";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { AlertTriangle, CheckCircle2, MailWarning, ReceiptText, RefreshCw } from "lucide-react";
import { Alert } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Spinner } from "@/components/ui/spinner";
import { useConfirm } from "@/components/confirm-dialog";
import { AdminViewOnlySectionBanner, ViewOnlyActionButton } from "@/components/admin/view-only-action";
import { chargeAxisDisplayName } from "@/lib/membership-charge-axis";
import { useAdminAreaEditAccess } from "@/hooks/use-admin-area-edit-access";
import { formatCents } from "@/lib/utils";
import {
  BILLING_VIEW_FORBIDDEN,
  financeLoadSentence,
  financeWriteSentence,
} from "@/app/(admin)/admin/finance/_lib/finance-refusals";
import { useClubTime } from "@/components/club-time-provider";
import { useClubFormat } from "@/components/club-format-provider";
import {
  CLOSE_ALREADY_PAID_REASON_MAX,
  everyActiveCoveredSubscriptionSettled,
  isChargeClosableAsAlreadyPaid,
  isChargeClosedAsAlreadyPaid,
  isOfficerDecisionException,
  isInvoicingPreviewWarning,
  STRAY_INVOICE_AFTER_CLOSE_CODE,
} from "@/lib/subscription-charge-already-paid";
import {
  MISSING_XERO_ACCOUNT_MAPPING_CODE,
  SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE,
} from "@/lib/xero-invoicing-off";

type BillingData = {
  preview: {
    seasonYear: number;
    decisionDate: string;
    dueDays: number;
    totalCents: number;
    confirmationToken: string;
    // ALP-1462: members billed here whose other Xero invoices nobody has looked
    // for. Optional for an older cached payload.
    uncheckedForOtherInvoices?: number;
    // ALP-1462: and those the repair cannot check.
    couldNotCheckForOtherInvoices?: Array<{ memberId: string; memberName: string }>;
    ageUpAdjustments?: SubscriptionBillingAgeUpAdjustment[];
    entries: Array<{
      key: string;
      // Exactly one of these two is populated per entry — a category entry
      // carries membershipTypeName null (chargeAxisDisplayName resolves the
      // one that applies).
      membershipTypeName: string | null;
      subscriptionCategoryName?: string | null;
      billingBasis: string;
      prorationRule: string;
      chargedAmountCents: number;
      coveredMonths: number;
      // #2161 (D2): present on a PER_FAMILY entry; identifies the family group an
      // operator can mark as already invoiced.
      familyGroupId: string | null;
      xeroAccountCode: string | null;
      xeroItemCode: string | null;
      recipient: { name: string };
      coveredMembers: Array<{ id: string; name: string }>;
    }>;
    // `code` lets an invoicing warning (#4110) render apart from the exceptions
    // that withhold an invoice; optional for an older cached payload.
    exceptions: Array<{ fingerprint: string; message: string; code?: string }>;
    // #2148 (D1): members exempt from a subscription by their age tier (no fee
    // required by design). Shown in a collapsed informational "Exempt" section,
    // never raised as MISSING_FEE_SCHEDULE. Optional so an older cached response
    // without the field still renders.
    // `exemptBy` (#4496) is "MEMBERSHIP_TYPE" for a subscription-category
    // member whose membership type needs no subscription; optional so an
    // older cached response still renders as age-tier rows.
    exemptMembers?: Array<{
      memberId: string;
      memberName: string;
      ageTier: string | null;
      exemptBy?: "AGE_TIER" | "MEMBERSHIP_TYPE";
      membershipTypeName?: string;
    }>;
    // #2147 (D3): members suppressed from the preview because their season
    // subscription already holds a live Xero invoice. Shown in a collapsed
    // "Already invoiced" section with their invoice number, never re-billed.
    alreadyInvoiced: SubscriptionBillingPreview["alreadyInvoiced"];
    // #2147 FINDING 1: family groups suppressed from a second PER_FAMILY charge
    // because a group member already holds a live season invoice or an active
    // coverage claim. Shown in the same "Already invoiced" section, labelled as
    // covering the whole family group, never re-billed.
    alreadyInvoicedFamilies?: Array<{
      familyGroupId: string;
      holderMemberId: string | null;
      holderName: string | null;
      xeroInvoiceNumber: string | null;
      status: string | null;
      membersCovered: number;
      // #2161 FINDING 1: true when the auto-detected holder suppressed the family
      // via the fail-closed path (its own billing basis could not be resolved).
      holderBasisUnresolvable?: boolean;
      // #2161 (D2): true when an operator marker suppresses the family. The marker
      // fields describe who marked it and any note.
      operatorMarked?: boolean;
      markerNote?: string | null;
      markedByName?: string | null;
      markedAt?: string | null;
    }>;
    // Subscription-category decoupling (review finding): 2+ members billed
    // SOLO under the SAME subscription category this run, because they are
    // not in a shared FamilyGroup — each bills the full flat rate
    // separately, which can cost MORE than their individual membership-type
    // rates for a couple/family-style category. Billing itself is
    // unaffected (a genuinely standalone category is not an error), but
    // this is surfaced so the confirming officer notices and can group the
    // members into a FamilyGroup before confirming, if that was the intent.
    // Optional so an older cached response without the field still renders.
    ungroupedCategoryMembers?: Array<{
      subscriptionCategoryId: string;
      subscriptionCategoryName: string;
      members: Array<{ memberId: string; memberName: string }>;
    }>;
  };
  charges: Array<{
    id: string;
    status: string;
    billingBasis: string;
    // Exactly one of these two is populated per charge — see the matching
    // comment on `preview.entries` above.
    membershipTypeName: string | null;
    subscriptionCategoryName?: string | null;
    chargedAmountCents: number;
    recipientName: string;
    xeroInvoiceId: string | null;
    xeroInvoiceNumber: string | null;
    lastErrorCode: string | null;
    lastErrorMessage: string | null;
    // #4519: billed in the app only (no Xero invoice, ever), and cash recorded on
    // it that pays nothing now. Optional for an older cached payload.
    appOnly?: boolean;
    heldCents?: number;
    // #4098: an older cached payload may omit releasedAt/subscription; the
    // close is then not offered, and the server would refuse it anyway.
    coverage: Array<{ memberName: string; releasedAt?: string | null; subscription?: { status: string } }>;
  }>;
  exceptions: Array<{ id: string; fingerprint: string; message: string; code?: string }>;
  // #4986: the effective xeroIntegration module, and (only while it is off) the
  // season's charges still waiting for Xero. Optional for an older cached
  // payload, which predates the guard and is read as Xero on.
  xeroInvoicing?: { enabled: boolean; awaitingXeroCount: number };
  settings: { invoiceDueDays: number; familyBillingMode: FamilyBillingMode };
};

/** Whether every member the charge covers now is paid or owes nothing. False for an older cached payload that does not say. */
const chargeSettled = (charge: BillingData["charges"][number]): boolean =>
  charge.coverage.every((row) => row.subscription !== undefined) &&
  everyActiveCoveredSubscriptionSettled(charge.coverage.map((row) => ({ releasedAt: row.releasedAt ?? null, subscription: row.subscription! })));

/**
 * A charge's state in words. One billed in the app only has no delivery to
 * report: it is owed, paid, or let off when its last member left. A family's is
 * paid once every member it covers is marked, so a part-marked one says so.
 */
function chargeBadge(charge: BillingData["charges"][number]): string {
  if (!charge.appOnly) return charge.status.replaceAll("_", " ");
  if (charge.status === "VOIDED") return "In the app: let off";
  const paid = charge.coverage.some((row) => row.releasedAt == null && row.subscription?.status === "PAID");
  if (!paid) return "In the app: owed";
  return chargeSettled(charge) ? "In the app: paid" : "In the app: owed, some members marked paid";
}

function InvoicedMembers({ rows, seasonYear, canEdit, disabled, post }: {
  rows: SubscriptionBillingPreview["alreadyInvoiced"];
  seasonYear: number;
  canEdit: boolean | undefined;
  disabled: boolean;
  post: (body: Record<string, unknown>) => Promise<boolean>;
}) {
  const { confirm, confirmDialog } = useConfirm();
  async function excludeInvoice(memberId: string, name: string, invoice: { id: string; number: string | null }) {
    const accepted = await confirm({
      title: `Exclude ${invoice.number ?? invoice.id} for ${name}?`,
      description: `Only do this if the invoice is not a subscription for ${seasonYear}. The next run may bill the member or family again. Nothing changes in Xero. This cannot be undone. Mark family as already invoiced can hold the family again, but not a member billed on their own: if that invoice is voided later, they are billed again.`,
      confirmLabel: "Exclude invoice",
    });
    if (accepted) await post({ action: "EXCLUDE_OTHER_INVOICE", seasonYear, memberId, invoiceId: invoice.id });
  }
  return <>
    {confirmDialog}
    <ul className="mt-2 space-y-1">
      {rows.map((row) => (
        <li key={row.memberId} className="flex flex-wrap items-center justify-between gap-2">
          <span>{row.memberName}</span>
          {row.xeroInvoiceNumber || !row.otherInvoices?.length ? (
            <span className="tabular-nums text-muted-foreground">
              {row.xeroInvoiceNumber ?? "No Xero number"} · {row.status.replaceAll("_", " ")}
            </span>
          ) : null}
          {row.otherInvoices?.map((invoice) => (
            <span key={invoice.id} className="flex items-center gap-2">
              {invoice.number ?? invoice.id}
              <ViewOnlyActionButton canEdit={canEdit} describeReason={false} type="button" size="sm" variant="outline" disabled={disabled}
                onClick={() => void excludeInvoice(row.memberId, row.memberName, invoice)}>Not a subscription for this season</ViewOnlyActionButton>
            </span>
          ))}
        </li>
      ))}
    </ul>
  </>;
}

/** ALP-1462: no warning below says nothing about a member whose other Xero invoices nobody has looked for. */
function UncheckedMembersNote({ count, couldNotCheck }: { count: number; couldNotCheck: ReadonlyArray<{ memberName: string }> }) {
  return (
    <>
      {count > 0 ? (
        <p className="text-sm">
          {count === 1 ? "1 member billed here has" : `${count} members billed here have`} not been checked for other invoices in Xero. Press Repair Stale Linked Members, then refresh this preview.
        </p>
      ) : null}
      {couldNotCheck.length > 0 ? (
        <p className="text-sm">
          {couldNotCheck.length === 1 ? "1 member" : `${couldNotCheck.length} members`} billed here could not be checked for other invoices. Look at their invoices in Xero before you confirm: {couldNotCheck.map(({ memberName }) => memberName).join(", ")}.
        </p>
      ) : null}
    </>
  );
}

export function SubscriptionBillingPanel({ seasonYear }: { seasonYear: number }) {
  const format = useClubFormat();
  const { confirm, confirmDialog } = useConfirm();
  const canEditFinance = useAdminAreaEditAccess("finance");
  // The default decision date is the CLUB's today, not the build's
  // `NEXT_PUBLIC_TZ` — the server interprets it in club time, so seeding it from
  // a constant fixed at build time hides or invents a day whenever that constant
  // is not the club's persisted zone, which includes every deployment that sets
  // only `TZ` (CT-4, #2870; INV-CONFIG-002).
  const clubTime = useClubTime();
  const [decisionDate, setDecisionDate] = useState<string>(() =>
    clubTime.today(),
  );
  const [data, setData] = useState<BillingData | null>(null);
  const [dueDays, setDueDays] = useState("30");
  const [familyBillingMode, setFamilyBillingMode] = useState<FamilyBillingMode>("BILL_FAMILY_VIA_BILLING_MEMBER");
  const [loading, setLoading] = useState(true);
  const [working, setWorking] = useState(false);
  // #2161 (D2): the family entry whose "mark as already invoiced" note editor is
  // open, and the draft note. null = no editor open.
  const [markingFamilyGroupId, setMarkingFamilyGroupId] = useState<string | null>(null);
  const [markNote, setMarkNote] = useState("");
  // #4098: the conflicted charge whose "close as already paid" reason editor is
  // open, and the draft reason. null = no editor open.
  const [closingChargeId, setClosingChargeId] = useState<string | null>(null);
  const [closeReason, setCloseReason] = useState("");
  const [loadFeedback, setLoadFeedback] = useState<{ kind: "error"; text: string } | null>(null);
  const [mutationFeedback, setMutationFeedback] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const loadGeneration = useRef(0);
  const selectionRef = useRef({ seasonYear, decisionDate });
  const xeroInvoicingOff = data?.xeroInvoicing?.enabled === false;
  const awaitingXeroCount = data?.xeroInvoicing?.awaitingXeroCount ?? 0;
  const adjustments = data?.preview.ageUpAdjustments ?? [];
  // #4986, #4519: with Xero off no account mapping is needed, and the screen that
  // sets it is hidden, so an exception saved while it was on is not shown.
  const visibleItems = data
    ? [...new Map([...data.preview.exceptions, ...data.exceptions].map((item) => [item.fingerprint, item])).values()]
        .filter((item) => !(xeroInvoicingOff && item.code === MISSING_XERO_ACCOUNT_MAPPING_CODE))
    : [];
  // #4110: a warning about a charge confirming still invoices is shown apart
  // from the exceptions that withhold an invoice, and is not counted with them.
  const visibleExceptions = visibleItems.filter((item) => !isInvoicingPreviewWarning(item.code ?? ""));
  // #4110 decision 4: a member Finance must decide how to bill is counted and
  // listed apart, so the officer is asked rather than left to find it.
  const needsDecision = visibleExceptions.filter((item) => isOfficerDecisionException(item.code ?? ""));
  const otherExceptions = visibleExceptions.filter((item) => !isOfficerDecisionException(item.code ?? ""));
  const previewWarnings = visibleItems.filter((item) => isInvoicingPreviewWarning(item.code ?? ""));

  const load = useCallback(async () => {
    const selection = selectionRef.current;
    const generation = ++loadGeneration.current;
    setLoading(true);
    setData(null);
    setLoadFeedback(null);
    const fallback = "Could not load billing preview.";
    try {
      const response = await fetch(`/api/admin/subscription-billing?seasonYear=${selection.seasonYear}&decisionDate=${selection.decisionDate}`);
      if (!response.ok) {
        const text = await financeLoadSentence(response, fallback, BILLING_VIEW_FORBIDDEN);
        if (generation !== loadGeneration.current) return;
        setLoadFeedback({ kind: "error", text });
        return;
      }
      const body = await response.json();
      if (generation !== loadGeneration.current) return;
      setData(body);
      setDueDays(String(body.settings.invoiceDueDays));
      setFamilyBillingMode(body.settings.familyBillingMode);
    } catch {
      if (generation !== loadGeneration.current) return;
      setData(null);
      setLoadFeedback({ kind: "error", text: fallback });
    } finally {
      if (generation === loadGeneration.current) setLoading(false);
    }
  }, []);

  useLayoutEffect(() => {
    selectionRef.current = { seasonYear, decisionDate };
  }, [decisionDate, seasonYear]);

  useEffect(() => {
    void load();
  }, [load, decisionDate, seasonYear]);

  /** Resolves true when the action succeeded. */
  async function post(body: Record<string, unknown>): Promise<boolean> {
    setWorking(true);
    setMutationFeedback(null);
    const fallback = "Billing action failed.";
    try {
      const response = await fetch("/api/admin/subscription-billing", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) {
        setData(null);
        setMutationFeedback({ kind: "error", text: await financeWriteSentence(response, fallback) });
        return false;
      }
      const result = await response.json();
      setMutationFeedback({ kind: "success", text: result.message || "Billing action completed." });
      await load();
      return true;
    } catch {
      setData(null);
      setMutationFeedback({ kind: "error", text: fallback });
      return false;
    } finally {
      setWorking(false);
    }
  }

  // #2148 (D2): the Refresh button reconciles stale persisted exceptions for a
  // finance-EDIT user via the edit-gated POST action, and stays a plain
  // read-only reload for a finance-VIEW user. Mount-time and post-action reloads
  // always go through the read-only GET (load), so the view never mutates.
  async function refreshPreview() {
    if (canEditFinance) {
      await post({ action: "REFRESH_PREVIEW", seasonYear, decisionDate });
    } else {
      await load();
    }
  }

  // #2161 (D2): mark a family as already invoiced (suppresses its PER_FAMILY
  // charge). The inline note editor IS the confirm step; the optional note is
  // sent only when non-empty.
  async function markFamily(familyGroupId: string) {
    const note = markNote.trim();
    setMarkingFamilyGroupId(null);
    setMarkNote("");
    await post({ action: "MARK_FAMILY_INVOICED", seasonYear, familyGroupId, ...(note ? { note } : {}) });
  }

  // #4098: Close is offered only where the close can succeed — an already-paid
  // conflict whose every active covered subscription is settled (PAID, or
  // NOT_REQUIRED for an exempt member). A partly paid
  // charge shows its conflict message, which names the paths that work.
  const canOfferClose = (charge: BillingData["charges"][number]) =>
    isChargeClosableAsAlreadyPaid(charge) && chargeSettled(charge);

  // #4098: the inline reason editor IS the confirm step, as for the family
  // marker; the reason is required and the server refuses a blank one. A
  // refused close keeps the editor and the typed reason for the next attempt.
  async function closeAlreadyPaid(chargeId: string) {
    const reason = closeReason.trim();
    if (!reason) return;
    if (await post({ action: "CLOSE_ALREADY_PAID", chargeId, reason })) {
      setClosingChargeId(null);
      setCloseReason("");
    }
  }

  async function unmarkFamily(familyGroupId: string) {
    const accepted = await confirm({
      title: "Unmark this family?",
      description: "The family will be billed again in the next preview. Only do this if the family was not actually invoiced for this season.",
      confirmLabel: "Unmark family",
    });
    if (!accepted) return;
    await post({ action: "UNMARK_FAMILY_INVOICED", seasonYear, familyGroupId });
  }

  async function confirmBatch() {
    if (!data || data.preview.seasonYear !== seasonYear || data.preview.decisionDate !== decisionDate) return;
    const warningCount = data.preview.exceptions.filter((item) => isInvoicingPreviewWarning(item.code ?? "")).length;
    const withheldCount = data.preview.exceptions.length - warningCount;
    const decisionCount = data.preview.exceptions.filter((item) => isOfficerDecisionException(item.code ?? "")).length;
    // #5190 PR 3: the age-up wording only for a batch that carries age-ups, so a
    // club not on "Age today" sees the dialog exactly as before.
    const { ageUpTopUpCents, ageUpCreditCents } = ageUpAdjustmentTotals(adjustments);
    const amountSentence = xeroInvoicingOff
      ? `${formatCents(data.preview.totalCents, format)} will be billed in the app only. Later fee or family changes cannot undo it. ${SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE}${adjustments.length ? ` The ${adjustments.length} age-group adjustment${adjustments.length === 1 ? "" : "s"} below ${adjustments.length === 1 ? "is" : "are"} not raised while Xero is off.` : ""}`
      : adjustments.length
      ? `This batch will invoice ${formatCents(data.preview.totalCents + ageUpTopUpCents, format)}${ageUpCreditCents ? ` and credit ${formatCents(ageUpCreditCents, format)}` : ""}. Later fee or family changes cannot undo it.`
      : `${formatCents(data.preview.totalCents, format)} will be snapshotted. This creates durable Xero invoice work and cannot be undone by later fee or family changes.`;
    const accepted = await confirm({
      title: `Create ${data.preview.entries.length} annual membership charge${data.preview.entries.length === 1 ? "" : "s"}${xeroInvoicingOff ? " in the app only" : ""}${adjustments.length && !xeroInvoicingOff ? ` and ${adjustments.length} age-group adjustment${adjustments.length === 1 ? "" : "s"}` : ""}?`,
      description: `${amountSentence} ${withheldCount} exception${withheldCount === 1 ? "" : "s"} will be recorded without ${xeroInvoicingOff ? "billing" : "invoicing"}${decisionCount > 0 ? `, ${decisionCount} of them needing your decision` : ""}.${warningCount > 0 ? ` ${warningCount} warning${warningCount === 1 ? "" : "s"} below: confirming ${xeroInvoicingOff ? "bills" : "invoices"} ${warningCount === 1 ? "that charge" : "those charges"}.` : ""}`,
      confirmLabel: xeroInvoicingOff ? "Confirm in the app only" : "Confirm annual batch",
    });
    if (!accepted) return;
    await post({
      action: "CONFIRM_ANNUAL_BATCH",
      seasonYear,
      decisionDate,
      confirmationToken: data.preview.confirmationToken,
      confirmed: true,
    });
  }

  /*
    #2160: the view-only explanation lives here, once, at the top of the section —
    announced on arrival and ahead of the controls it explains — instead of on
    each disabled button below. The `role="status"` wrapper is permanently
    mounted so the live region is registered in the accessibility tree before its
    content appears; a region injected already-populated is silently dropped by
    some screen-reader/browser pairings. It sits OUTSIDE the `space-y-*` stack so
    the empty wrapper an edit-capable admin gets costs no layout.
  */
  const viewOnlyBanner = (
    <AdminViewOnlySectionBanner canEdit={canEditFinance} className="mb-4">
      Finance view access can inspect previews and charge history. Finance edit access is required to change settings, confirm billing, retry Xero delivery, or close a charge as already paid.
    </AdminViewOnlySectionBanner>
  );

  return (
    <Card>
      {confirmDialog}
      <CardHeader>
        <CardTitle headingLevel={2} className="flex items-center gap-2"><ReceiptText className="h-5 w-5" /> Annual Membership Fee billing</CardTitle>
      </CardHeader>
      <CardContent>
        {viewOnlyBanner}
        <div className="space-y-4">
        <p className="text-sm text-muted-foreground">
          Preview first, then explicitly confirm. Confirmation freezes fee, proration, recipient, family coverage, due days, and amount{xeroInvoicingOff ? "." : " before Xero work is queued."}
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <div className="space-y-1"><Label htmlFor="subscription-decision-date">Decision date</Label><Input id="subscription-decision-date" type="date" value={decisionDate} onChange={(event) => { setData(null); setDecisionDate(event.target.value); }} /></div>
          <Button type="button" variant="outline" onClick={() => void refreshPreview()} disabled={loading || working}><RefreshCw className="mr-1 h-4 w-4" /> Refresh preview</Button>
          <div className="space-y-1"><Label htmlFor="subscription-due-days">Invoice due days</Label><Input id="subscription-due-days" className="w-28" type="number" min={1} max={365} value={dueDays} disabled={!canEditFinance} onChange={(event) => setDueDays(event.target.value)} /></div>
          <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} type="button" variant="outline" disabled={working || Number(dueDays) < 1 || Number(dueDays) > 365} onClick={() => void post({ action: "UPDATE_SETTINGS", invoiceDueDays: Number(dueDays) })}>Save due days</ViewOnlyActionButton>
        </div>
        <div className="space-y-2 rounded-md border p-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="family-billing-mode">Family billing mode</Label>
              <Select value={familyBillingMode} onValueChange={(value) => setFamilyBillingMode(value as FamilyBillingMode)} disabled={!canEditFinance || working}>
                <SelectTrigger id="family-billing-mode" className="w-80"><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="BILL_FAMILY_VIA_BILLING_MEMBER">Bill families via a billing member</SelectItem>
                  <SelectItem value="BILL_MEMBERS_INDIVIDUALLY">Bill members individually</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {/* Save the mode with the last-SAVED due days (data.settings), not the
                possibly-dirty input, so switching the mode never silently
                persists an unsaved due-days edit. Due days are changed only via
                the separate "Save due days" button above. */}
            <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} type="button" variant="outline" disabled={working || !data} onClick={() => { if (!data) return; void post({ action: "UPDATE_SETTINGS", invoiceDueDays: data.settings.invoiceDueDays, familyBillingMode }); }}>Save billing mode</ViewOnlyActionButton>
          </div>
          <p className="text-sm text-muted-foreground">
            {familyBillingMode === "BILL_FAMILY_VIA_BILLING_MEMBER"
              ? "Each family is invoiced once, to the billing member nominated on Membership & Joining Fees. Per-family fee schedules are allowed and families without an active billing member are flagged as exceptions."
              : "Every member is invoiced directly. The family billing members card is hidden, no billing-member exceptions are raised, and per-family fee schedules are disabled."}
          </p>
        </div>
        {mutationFeedback ? <Alert variant={mutationFeedback.kind === "success" ? "success" : "error"}>{mutationFeedback.text}</Alert> : null}
        {loadFeedback ? <Alert variant="error">{loadFeedback.text}</Alert> : null}
        {loading ? <Spinner label="Building subscription billing preview…" /> : data ? (
          <>
            {xeroInvoicingOff ? (
              <Alert variant="info" title="Confirming bills in the app only">
                {SUBSCRIPTION_BILLED_IN_APP_ONLY_MESSAGE} Tell each member what they owe. When they pay, record it in the subscriptions list with Mark as paid (manual). For a family charge, mark every member it covers.
              </Alert>
            ) : null}
            {xeroInvoicingOff && awaitingXeroCount > 0 ? (
              <Alert variant="warning" title={`${awaitingXeroCount} charge${awaitingXeroCount === 1 ? " is" : "s are"} waiting for Xero`}>
                {awaitingXeroCount === 1 ? "This charge was" : "These charges were"} queued for this season before Xero was switched off. When Xero is switched back on, the invoice{awaitingXeroCount === 1 ? " is" : "s are"} raised (if not already) and emailed automatically. Before switching it on, record every member who has already paid with Mark as paid (manual): a charge not yet invoiced in Xero is then held for your review instead of being invoiced.
              </Alert>
            ) : null}
            <div className="grid gap-3 sm:grid-cols-5">
              <div><p className="text-xs text-muted-foreground">Charges</p><p className="text-xl font-semibold tabular-nums">{data.preview.entries.length}</p></div>
              <div><p className="text-xs text-muted-foreground">{adjustments.length ? "Annual charges before adjustments" : "Preview total"}</p><p className="text-xl font-semibold tabular-nums">{formatCents(data.preview.totalCents, format)}</p></div>
              <div><p className="text-xs text-muted-foreground">Open exceptions</p><p className="text-xl font-semibold tabular-nums">{visibleExceptions.length}</p></div>
              <div><p className="text-xs text-muted-foreground">Needs your decision</p><p className="text-xl font-semibold tabular-nums">{needsDecision.length}</p></div>
              <div><p className="text-xs text-muted-foreground">Due</p><p className="text-xl font-semibold tabular-nums">{data.preview.dueDays} days</p></div>
            </div>
            <UncheckedMembersNote count={data.preview.uncheckedForOtherInvoices ?? 0} couldNotCheck={data.preview.couldNotCheckForOtherInvoices ?? []} />
            {data.preview.entries.length > 0 || adjustments.length > 0 ? (
              <div className="space-y-2">
                {data.preview.entries.map((entry) => (
                  <div key={entry.key} className="rounded-md border p-3 text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-medium">{chargeAxisDisplayName({ membershipTypeName: entry.membershipTypeName, subscriptionCategoryName: entry.subscriptionCategoryName ?? null })} · {entry.recipient.name}</span><span className="tabular-nums">{formatCents(entry.chargedAmountCents, format)}</span></div>
                    <p className="text-muted-foreground">{entry.billingBasis.replaceAll("_", " ")} · {entry.coveredMonths}/12 months · covers {entry.coveredMembers.map((member) => member.name).join(", ")}{entry.xeroAccountCode && !xeroInvoicingOff ? ` · Xero ${entry.xeroAccountCode}${entry.xeroItemCode ? ` / ${entry.xeroItemCode}` : ""}` : ""}</p>
                    {/* #2161 (D2): a PER_FAMILY charge can be marked as already
                        invoiced when the operator knows an ambiguous legacy
                        invoice already covered the family. */}
                    {entry.billingBasis === "PER_FAMILY" && entry.familyGroupId ? (
                      markingFamilyGroupId === entry.familyGroupId ? (
                        <div className="mt-2 space-y-2 rounded-md border border-dashed p-2">
                          {/* #2264 — the "INV-…" example left the placeholder,
                              where it read as a note already typed, and folded
                              into the label clause that was already naming what
                              to write, so this row keeps ONE description. */}
                          <Label htmlFor={`mark-note-${entry.familyGroupId}`}>Note (optional) — e.g. the covering invoice number, INV-…</Label>
                          <Input id={`mark-note-${entry.familyGroupId}`} value={markNote} onChange={(event) => setMarkNote(event.target.value)} maxLength={500} />
                          <div className="flex flex-wrap gap-2">
                            <Button type="button" size="sm" disabled={working} onClick={() => void markFamily(entry.familyGroupId!)}>Confirm — mark as already invoiced</Button>
                            <Button type="button" size="sm" variant="outline" disabled={working} onClick={() => { setMarkingFamilyGroupId(null); setMarkNote(""); }}>Cancel</Button>
                          </div>
                        </div>
                      ) : (
                        <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} type="button" size="sm" variant="outline" className="mt-2" disabled={working} onClick={() => { setMarkingFamilyGroupId(entry.familyGroupId); setMarkNote(""); }}>Mark family as already invoiced</ViewOnlyActionButton>
                      )
                    ) : null}
                  </div>
                ))}
                <AgeUpAdjustmentsList adjustments={adjustments} format={format} />
                <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} type="button" onClick={() => void confirmBatch()} disabled={working || (xeroInvoicingOff && data.preview.entries.length === 0)}>{xeroInvoicingOff ? "Confirm in the app only" : "Confirm and queue annual batch"}</ViewOnlyActionButton>
              </div>
            ) : <Alert variant="info">No new charges are available for this preview. Existing immutable coverage is not regenerated.</Alert>}
            {(data.preview.exemptMembers ?? []).length > 0 ? (
              <details className="rounded-md border p-3 text-sm">
                <summary className="cursor-pointer font-medium">
                  Exempt ({(data.preview.exemptMembers ?? []).length}) — no subscription required by {(data.preview.exemptMembers ?? []).some((row) => row.exemptBy === "MEMBERSHIP_TYPE") ? "age tier or membership type" : "age tier"}
                </summary>
                <p className="mt-1 text-muted-foreground">
                  These members are in an age tier, or hold a membership type, that does not require a paid subscription, so no annual fee is charged and no MISSING_FEE_SCHEDULE exception is raised. Confirming the batch records a NOT_REQUIRED subscription for the season.
                </p>
                <ul className="mt-2 space-y-1">
                  {(data.preview.exemptMembers ?? []).map((row) => (
                    <li key={row.memberId} className="flex flex-wrap items-center justify-between gap-2">
                      <span>{row.memberName}</span>
                      <span className="tabular-nums text-muted-foreground">
                        {row.exemptBy === "MEMBERSHIP_TYPE"
                          ? `Membership type: ${row.membershipTypeName ?? "not required"}`
                          : row.ageTier ? row.ageTier.replaceAll("_", " ") : "No age tier"}
                      </span>
                    </li>
                  ))}
                </ul>
              </details>
            ) : null}
            {(data.preview.ungroupedCategoryMembers ?? []).length > 0 ? (
              <Alert variant="warning">
                <p className="font-medium">
                  {(data.preview.ungroupedCategoryMembers ?? []).reduce((sum, row) => sum + row.members.length, 0)} member(s) sharing a subscription category are billed separately, not as one group
                </p>
                <p className="mt-1 text-muted-foreground">
                  Each is still billed the full category rate on their own — for a couple/family-style category this can cost MORE than their individual membership-type rates. They are not in the same family group, which is required for a category to bill them together. Group them on their Family card, or leave as-is if this club genuinely bills this category per person.
                </p>
                <ul className="mt-2 space-y-2">
                  {(data.preview.ungroupedCategoryMembers ?? []).map((row) => (
                    <li key={row.subscriptionCategoryId}>
                      <span className="font-medium">{row.subscriptionCategoryName}:</span>{" "}
                      {row.members.map((member) => member.memberName).join(", ")}
                    </li>
                  ))}
                </ul>
              </Alert>
            ) : null}
            {((data.preview.alreadyInvoiced ?? []).length + (data.preview.alreadyInvoicedFamilies ?? []).length) > 0 ? (
              <details className="rounded-md border p-3 text-sm">
                <summary className="cursor-pointer font-medium">
                  Already invoiced ({(data.preview.alreadyInvoiced ?? []).length + (data.preview.alreadyInvoicedFamilies ?? []).length}) — suppressed to avoid double-billing
                </summary>
                <p className="mt-1 text-muted-foreground">
                  These members already have a Xero invoice for this season, so they are not re-billed. Record payment against the existing invoice in Xero (or void it there to re-bill).
                </p>
                {(data.preview.alreadyInvoiced ?? []).length > 0 ? (
                  <InvoicedMembers rows={data.preview.alreadyInvoiced} seasonYear={data.preview.seasonYear} canEdit={canEditFinance}
                    disabled={working || data.preview.seasonYear !== seasonYear} post={post} />
                ) : null}
                {(data.preview.alreadyInvoicedFamilies ?? []).length > 0 ? (
                  <ul className="mt-2 space-y-2">
                    {(data.preview.alreadyInvoicedFamilies ?? []).map((row) => (
                      <li key={row.familyGroupId} className="flex flex-wrap items-center justify-between gap-2">
                        <span>
                          {row.holderName ? `${row.holderName}’s family` : "Family"} — covers the whole family group ({row.membersCovered} {row.membersCovered === 1 ? "member" : "members"})
                          {row.operatorMarked ? (
                            <>
                              {" "}
                              <Badge variant="secondary">Operator marked</Badge>
                              {row.markerNote ? <span className="text-muted-foreground"> · {row.markerNote}</span> : null}
                            </>
                          ) : null}
                          {!row.operatorMarked && row.holderBasisUnresolvable ? (
                            <>
                              {" "}
                              <Badge variant="outline" title="The invoice holder's own membership fee basis could not be resolved, so the family is suppressed conservatively. Resolve the holder's type/fee or void the invoice to re-bill.">Unresolved basis</Badge>
                            </>
                          ) : null}
                        </span>
                        <span className="flex items-center gap-2">
                          <span className="tabular-nums text-muted-foreground">
                            {row.operatorMarked && !row.xeroInvoiceNumber
                              ? "Marked by operator"
                              : `${row.xeroInvoiceNumber ?? "No Xero number"}${row.status ? ` · ${row.status.replaceAll("_", " ")}` : ""}`}
                          </span>
                          {row.operatorMarked ? (
                            <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} type="button" size="sm" variant="outline" disabled={working} onClick={() => void unmarkFamily(row.familyGroupId)}>Unmark</ViewOnlyActionButton>
                          ) : null}
                        </span>
                      </li>
                    ))}
                  </ul>
                ) : null}
              </details>
            ) : null}
            {needsDecision.length > 0 ? (
              <Alert variant="warning"><div className="space-y-1"><p className="font-medium">Needs your decision — no invoice created</p>{needsDecision.map((item) => <p key={item.fingerprint}>{item.message}</p>)}</div></Alert>
            ) : null}
            {otherExceptions.length > 0 ? (
              <Alert variant="warning"><div className="space-y-1"><p className="font-medium">Billing exceptions — no invoice created</p>{otherExceptions.map((item) => <p key={item.fingerprint}>{item.message}</p>)}</div></Alert>
            ) : null}
            {previewWarnings.length > 0 ? (
              <Alert variant="warning"><div className="space-y-1"><p className="font-medium">Check before confirming — these charges will be {xeroInvoicingOff ? "billed in the app only" : "invoiced"}</p>{previewWarnings.map((item) => <p key={item.fingerprint}>{item.message}</p>)}</div></Alert>
            ) : null}
            {data.charges.length > 0 ? (
              <div className="space-y-2">
                <h3 className="font-medium">Durable charge queue</h3>
                {data.charges.map((charge) => (
                  <div key={charge.id} className="flex flex-wrap items-center justify-between gap-3 rounded-md border p-3 text-sm">
                    <div><p className="font-medium">{chargeAxisDisplayName({ membershipTypeName: charge.membershipTypeName, subscriptionCategoryName: charge.subscriptionCategoryName ?? null })} · {charge.recipientName} · {formatCents(charge.chargedAmountCents, format)}</p><p className="text-muted-foreground">{charge.coverage.map((row) => row.memberName).join(", ")} · {charge.appOnly ? "Billed in the app only" : charge.xeroInvoiceNumber ?? "No Xero number yet"}</p>{charge.heldCents ? <p>{formatCents(charge.heldCents, format)} held for {charge.recipientName}. It is not refunded and is not credit they can spend.</p> : null}{charge.lastErrorMessage ? <p className="text-danger">{charge.lastErrorMessage}</p> : null}{isChargeClosedAsAlreadyPaid(charge) ? <p className="text-muted-foreground">{charge.lastErrorCode === STRAY_INVOICE_AFTER_CLOSE_CODE ? "Closed as already paid." : "Closed as already paid. No Xero invoice is raised for this charge."}</p> : null}</div>
                    <div className="flex items-center gap-2">
                      <Badge variant="secondary">{chargeBadge(charge)}</Badge>
                      {!charge.appOnly && (charge.status === "EMAIL_FAILED" || charge.status === "CONFLICT" || charge.status === "QUEUED" || charge.status === "INVOICE_CREATED") ? <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} size="sm" variant="outline" disabled={working || xeroInvoicingOff} onClick={() => void post({ action: "RETRY_CHARGE", chargeId: charge.id })}>{charge.status === "EMAIL_FAILED" ? <MailWarning className="mr-1 h-4 w-4" /> : charge.status === "CONFLICT" ? <AlertTriangle className="mr-1 h-4 w-4" /> : <CheckCircle2 className="mr-1 h-4 w-4" />} Retry</ViewOnlyActionButton> : null}
                      {canOfferClose(charge) && closingChargeId !== charge.id ? <ViewOnlyActionButton canEdit={canEditFinance} describeReason={false} type="button" size="sm" variant="outline" disabled={working} onClick={() => { setClosingChargeId(charge.id); setCloseReason(""); }}>Close: already paid</ViewOnlyActionButton> : null}
                    </div>
                    {canOfferClose(charge) && closingChargeId === charge.id ? (
                      <div className="basis-full space-y-2 rounded-md border border-dashed p-2">
                        <p id={`close-reason-help-${charge.id}`} className="text-muted-foreground">Closing records that every member on this charge has already paid. No Xero invoice will be raised for it, and Retry is no longer offered. If a payment was recorded by mistake, reverse it and Retry instead.</p>
                        <Label htmlFor={`close-reason-${charge.id}`}>Reason (required) — e.g. how and when they paid</Label>
                        <Input id={`close-reason-${charge.id}`} autoFocus required aria-required="true" aria-describedby={`close-reason-help-${charge.id}`} value={closeReason} onChange={(event) => setCloseReason(event.target.value)} maxLength={CLOSE_ALREADY_PAID_REASON_MAX} />
                        <div className="flex flex-wrap gap-2">
                          <Button type="button" size="sm" disabled={working || !closeReason.trim()} onClick={() => void closeAlreadyPaid(charge.id)}>Confirm — close as already paid</Button>
                          <Button type="button" size="sm" variant="outline" disabled={working} onClick={() => { setClosingChargeId(null); setCloseReason(""); }}>Cancel</Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </>
        ) : null}
        </div>
      </CardContent>
    </Card>
  );
}
