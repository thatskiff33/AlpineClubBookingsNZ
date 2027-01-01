"use client";

import { useEffect, useState } from "react";
import {
  Check,
  Copy,
  CreditCard,
  Landmark,
  Lock,
  LockOpen,
  Users,
} from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { OptionCard, OptionCardGroup } from "@/components/ui/option-card";
import StripeProvider from "@/components/stripe/StripeProvider";
import PaymentForm from "@/components/stripe/PaymentForm";
import { RedirectFailedNotice } from "@/components/stripe/redirect-failed-notice";
import { isPaymentProcessing } from "@/lib/payment-recovery-contract";
import {
  SettlementPaymentStatus,
  settlementReturnUrl,
  useSettlementPaymentCheck,
} from "@/components/group-booking/settlement-payment-check";
import {
  renderClientBookingMessage,
  type BookingMessageClubTokens,
} from "@/lib/booking-message-definitions";
import { formatCents } from "@/lib/utils";
import { formatStayDate } from "@/lib/club-time";
import { bookingStatusLabel } from "@/lib/status-colors";
import {
  bookingMoneyReviewSuffix,
  type BookingMoneyReconciliationView,
} from "@/lib/booking-money-reconciliation-audience";
import { useClubFormat } from "@/components/club-format-provider";
import { sendWrite } from "@/hooks/refused-write";
import { useActionFocusReturn } from "@/hooks/use-scroll-to-feedback";
import type { GroupBookingCreatedResponse } from "@/lib/group-booking-request-schemas";
import type { GroupSettlementInvoiceDisplay } from "@/lib/group-settlement-invoice-binding";
import { organiserHasPaidSettlement } from "@/lib/group-organiser-paid";
import {
  GROUP_JOINING_WRITE,
  GROUP_SETTLE_WRITE,
  OPEN_GROUP_WRITE,
  settleProblem,
  type SettleOutcome,
} from "@/components/group-booking/organiser-group-refusals";
import {
  InvoiceBlockedNotice,
  PaidGroupSummary,
  PendingGroupInvoice,
  WaitingJoinersNotice,
} from "@/components/group-booking/pending-group-invoice";

type PaymentMode = "EACH_PAYS_OWN" | "ORGANISER_PAYS";
type GroupStatus = "OPEN" | "CLOSED" | "CANCELLED";
type SettlePaymentMethod = "stripe" | "internet_banking";

interface JoinerRow {
  id: string;
  name: string;
  guestCount: number;
  status: string | null;
  priceCents: number | null;
  /**
   * #3278: the OFFICER-GATED view of THIS JOINER's booking — a different
   * member's. Required and non-nullable: the nullable shape it replaced could
   * not tell "not visible to you" apart from "reconciles fine", and rendered
   * both as nothing.
   */
  moneyReconciliation: BookingMoneyReconciliationView;
  isMember: boolean;
  /**
   * #3672 (`INV-PAY-109`): this joiner pays for their own place — every joiner
   * of an each-pays group, and a joiner of an organiser-pays group who arrived
   * after the settlement was paid. Never on the organiser's bill.
   */
  paysOwn: boolean;
}

interface SettlementState {
  status: string;
  amountCents: number;
  paidAt: string | null;
  /**
   * #3642: the bank-transfer reference while the settlement waits on its
   * emailed Internet Banking invoice, else null. Supplied by the server so a
   * reload shows the pending invoice instead of offering the method picker
   * again; the settle route refuses a re-size or card switch meanwhile.
   */
  internetBankingReference: string | null;
  /**
   * #3642: where that invoice has got to — being prepared, failed, raised, or
   * actually emailed — so the card never says "emailed" before it is. Null
   * when no invoice is outstanding.
   */
  invoiceDisplay: GroupSettlementInvoiceDisplay | null;
  /** #3642: the last invoice could not be raised; the club is sorting it out. */
  invoiceBlocked?: boolean;
}

export interface OrganiserGroupState {
  code: string;
  status: GroupStatus;
  paymentMode: PaymentMode;
  joinDeadline: string | null;
  maxJoiners: number | null;
  joiners: JoinerRow[];
  settlement: SettlementState | null;
}

const PAYMENT_MODE_LABEL: Record<PaymentMode, string> = {
  EACH_PAYS_OWN: "Each person pays their own beds",
  ORGANISER_PAYS: "You pay for everyone (settle one combined bill)",
};

function CopyButton({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 2000);
        } catch {
          // Clipboard can be unavailable (insecure context); selecting the
          // text manually still works, so fail quietly.
        }
      }}
    >
      {copied ? <Check className="mr-1 h-4 w-4" /> : <Copy className="mr-1 h-4 w-4" />}
      {copied ? "Copied" : label}
    </Button>
  );
}

export function OrganiserGroupBookingCard({
  bookingId,
  canOpenGroup,
  group: initialGroup,
  lodgeName = null,
}: {
  bookingId: string;
  canOpenGroup: boolean;
  group: OrganiserGroupState | null;
  /**
   * The lodge this booking is at (#2919 review), supplied by the server page
   * that renders the card. It stands in for `{{CLUB_LODGE_NAME}}` in the two
   * group messages below, so an organiser at a non-default lodge is not told
   * about the club's default one. Null falls back to the club-level value.
   */
  lodgeName?: string | null;
}) {
  const format = useClubFormat();
  const [group, setGroup] = useState<OrganiserGroupState | null>(initialGroup);

  // Create-group form state.
  const [paymentMode, setPaymentMode] = useState<PaymentMode>("EACH_PAYS_OWN");
  const [joinDeadline, setJoinDeadline] = useState("");
  const [maxJoiners, setMaxJoiners] = useState("");
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState("");

  // Management state.
  const [statusBusy, setStatusBusy] = useState(false);
  const [statusError, setStatusError] = useState("");

  // Settlement state.
  const [settleBusy, setSettleBusy] = useState(false);
  const [settleError, setSettleError] = useState("");
  const focusReturn = useActionFocusReturn();
  const [settleClientSecret, setSettleClientSecret] = useState<string | null>(null);
  const [settleAmountCents, setSettleAmountCents] = useState<number | null>(null);
  const [settleMessage, setSettleMessage] = useState("");
  const [settleComplete, setSettleComplete] = useState(false);
  // ALP-569: the settle route's "still processing" answer to a card payment.
  const [settleProcessing, setSettleProcessing] = useState("");
  const [internetBankingEnabled, setInternetBankingEnabled] = useState(false);
  const [settleMethod, setSettleMethod] = useState<SettlePaymentMethod>("stripe");
  const [settleReference, setSettleReference] = useState<string | null>(null);
  const [bookingMessages, setBookingMessages] = useState<Record<string, string>>({});
  // #2919 review: what this card's message tokens resolve to. Without them an
  // operator's {{CLUB_LODGE_NAME}} reached the organiser as literal braces.
  const [messageTokens, setMessageTokens] =
    useState<BookingMessageClubTokens | null>(null);

  // Internet Banking is an optional module; only offer it when it's on.
  useEffect(() => {
    fetch("/api/payments/options")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setInternetBankingEnabled(Boolean(data?.methods?.internetBanking?.enabled)))
      .catch(() => setInternetBankingEnabled(false));
  }, []);

  useEffect(() => {
    fetch("/api/booking-messages")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        setBookingMessages(data?.messages ?? {});
        setMessageTokens(data?.tokens ?? null);
      })
      .catch(() => {
        setBookingMessages({});
        setMessageTokens(null);
      });
  }, []);

  const [shareUrl, setShareUrl] = useState("");
  useEffect(() => {
    if (group && typeof window !== "undefined") {
      setShareUrl(`${window.location.origin}/join/${group.code}`);
    }
  }, [group]);

  async function openGroup() {
    setCreating(true);
    setCreateError("");
    const reply = await sendWrite(
      () =>
        fetch("/api/group-bookings", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            organiserBookingId: bookingId,
            paymentMode,
            joinDeadline: joinDeadline || null,
            maxJoiners: maxJoiners ? Number(maxJoiners) : null,
          }),
        }),
      OPEN_GROUP_WRITE,
    );
    setCreating(false);
    if (!reply.ok) {
      setCreateError(reply.message);
      return;
    }
    const opened = reply.body as unknown as GroupBookingCreatedResponse;
    setGroup({
      code: opened.joinCode,
      status: opened.status,
      paymentMode: opened.paymentMode,
      joinDeadline: opened.joinDeadline,
      maxJoiners: opened.maxJoiners,
      joiners: [],
      settlement: null,
    });
  }

  async function toggleStatus() {
    if (!group) return;
    const action = group.status === "OPEN" ? "close" : "reopen";
    setStatusBusy(true);
    setStatusError("");
    const reply = await sendWrite(
      () =>
        fetch(`/api/group-bookings/${encodeURIComponent(group.code)}`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ action }),
        }),
      GROUP_JOINING_WRITE,
    );
    setStatusBusy(false);
    if (reply.ok) setGroup({ ...group, status: reply.body.status as GroupStatus });
    else setStatusError(reply.message);
  }

  async function startSettle(methodOverride?: SettlePaymentMethod) {
    if (!group) return;
    const usingInternetBanking = methodOverride
      ? methodOverride === "internet_banking"
      : internetBankingEnabled && settleMethod === "internet_banking";
    focusReturn.capture();
    setSettleBusy(true);
    setSettleError("");
    setSettleMessage("");
    setSettleProcessing("");
    const reply = await sendWrite(
      () =>
        fetch(`/api/group-bookings/${encodeURIComponent(group.code)}/settle`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            paymentMethod: usingInternetBanking ? "internet_banking" : "stripe",
          }),
        }),
      GROUP_SETTLE_WRITE,
    );
    if (reply.ok) showSettleOutcome(reply.body as SettleOutcome);
    // #3635: a card payment Stripe is still processing is a wait, not a fault.
    else if (reply.status === 409 && isPaymentProcessing(reply.body)) setSettleProcessing(reply.message);
    else setSettleError(reply.message);
    setSettleBusy(false);
    focusReturn.release();
  }

  function showSettleOutcome(settled: SettleOutcome) {
    if (settled.outcome === "already_settled") {
      // What was paid, which the bill this page loaded with may predate.
      setSettleAmountCents(settled.amountCents);
      setSettleComplete(true);
    } else if (settled.outcome === "nothing_to_settle") {
      setSettleMessage("There are no confirmed joiners to settle yet.");
    } else if (settled.outcome === "invoice_sent") {
      // Internet Banking: the combined Xero invoice is emailed; show the
      // bank-transfer reference instead of opening the card flow.
      setSettleAmountCents(settled.amountCents);
      setSettleReference(settled.reference);
    } else if (settled.outcome === "ready" && settled.clientSecret) {
      setSettleAmountCents(settled.amountCents);
      setSettleClientSecret(settled.clientSecret);
    } else {
      setSettleError(settleProblem(settled.outcome));
    }
  }

  const { checkingPayment, redirectFailed, checkSettlementPayment } =
    useSettlementPaymentCheck(startSettle, () => setSettleClientSecret(null));

  // ---- No group yet: offer to open one (owner + eligible booking only) ----
  if (!group) {
    if (!canOpenGroup) return null;
    return (
      <Card>
        <CardHeader>
          <CardTitle headingLevel={2} className="flex items-center gap-2">
            <Users className="h-5 w-5" /> Invite others to join this trip
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <p className="text-sm text-muted-foreground">
            Open this booking up as a group so others can join on the same dates with a
            shareable link. You stay in control of who can join and how it&apos;s paid.
          </p>

          <div className="space-y-1">
            <Label htmlFor="paymentMode">How is it paid?</Label>
            <select
              id="paymentMode"
              className="h-10 w-full rounded-md border border-input bg-background px-2 text-sm"
              value={paymentMode}
              onChange={(e) => setPaymentMode(e.target.value as PaymentMode)}
            >
              <option value="EACH_PAYS_OWN">{PAYMENT_MODE_LABEL.EACH_PAYS_OWN}</option>
              <option value="ORGANISER_PAYS">{PAYMENT_MODE_LABEL.ORGANISER_PAYS}</option>
            </select>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="joinDeadline">Close to new joins after (optional)</Label>
              <Input
                id="joinDeadline"
                type="date"
                value={joinDeadline}
                onChange={(e) => setJoinDeadline(e.target.value)}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="maxJoiners">Max joiners (optional)</Label>
              <Input
                id="maxJoiners"
                type="number"
                min={1}
                max={200}
                value={maxJoiners}
                onChange={(e) => setMaxJoiners(e.target.value)}
              />
            </div>
          </div>

          {createError ? (
            <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
              {createError}
            </div>
          ) : null}

          <Button onClick={openGroup} disabled={creating}>
            {creating ? "Opening..." : "Open group booking"}
          </Button>
        </CardContent>
      </Card>
    );
  }

  // ---- Group exists: management view ----
  const isOrganiserPays = group.paymentMode === "ORGANISER_PAYS";
  const isCancelled = group.status === "CANCELLED";
  const activeJoiners = group.joiners.filter(
    (j) => j.status !== "CANCELLED" && j.status !== "BUMPED"
  );
  // #3672: the shared "organiser has paid" (server and card agree).
  const settledAlready = settleComplete || organiserHasPaidSettlement(group.settlement);
  // #3642: the pending invoice this session just asked for, or the one the
  // server says is still outstanding — never forgotten on a reload.
  const pendingReference = settleReference ?? group.settlement?.internetBankingReference ?? null;
  const settlementCents = settleAmountCents ?? group.settlement?.amountCents ?? null;
  // Just asked for this session: being prepared. Otherwise the server says.
  const invoiceDisplay: GroupSettlementInvoiceDisplay = settleReference
    ? "preparing"
    : (group.settlement?.invoiceDisplay ?? "preparing");
  // #3672: joiners on the organiser's bill. One who joined after it was paid
  // pays for themselves and is never counted as owed by the organiser.
  const organiserPaidJoiners = activeJoiners.filter((j) => !j.paysOwn);
  // `INV-HOST-060`: a joiner an officer has yet to approve is in no payment yet.
  const waitingJoiners = activeJoiners.filter((j) => j.status === "AWAITING_REVIEW");
  const paysOwnJoiners = activeJoiners.filter((j) => j.paysOwn && j.status !== "AWAITING_REVIEW");
  // #3642: joiners the organiser has not paid for — while an invoice is
  // outstanding, the ones not on it (PAYMENT_PENDING). Never hidden behind
  // "everyone is confirmed".
  const unsettledJoiners = organiserPaidJoiners.filter(
    (j) => j.status === "PAYMENT_PENDING" || j.status === "CONFIRMED"
  );
  // Not after a settle this session, which just committed them.
  const notOnInvoice = settleReference
    ? []
    : organiserPaidJoiners.filter((j) => j.status === "PAYMENT_PENDING");
  const sumCents = (rows: JoinerRow[]) => rows.reduce((sum, j) => sum + (j.priceCents ?? 0), 0);
  const invoiceTotalChanged =
    !settleReference &&
    settlementCents != null &&
    sumCents(organiserPaidJoiners.filter((j) => j.status === "CONFIRMED")) !== settlementCents;
  const outstandingCents = sumCents(unsettledJoiners);

  return (
    <Card>
      <CardHeader>
        <CardTitle headingLevel={2} className="flex items-center justify-between gap-2">
          <span className="flex items-center gap-2">
            <Users className="h-5 w-5" /> Group booking
          </span>
          <Badge
            variant="outline"
            className={
              group.status === "OPEN"
                ? "border-success-6 bg-success-3 text-success-11"
                : group.status === "CLOSED"
                  ? "border-border bg-muted text-muted-foreground"
                  : "border-danger-6 bg-danger-3 text-danger-11"
            }
          >
            {group.status}
          </Badge>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-5">
        <div className="space-y-3 rounded-md border bg-card p-3">
          <div>
            <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              Join code
            </p>
            <p className="mt-1 font-mono text-2xl font-semibold tracking-widest text-foreground">
              {group.code}
            </p>
          </div>
          {shareUrl ? (
            <div>
              <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                Shareable link
              </p>
              <p className="mt-1 break-all font-mono text-sm text-muted-foreground">{shareUrl}</p>
            </div>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <CopyButton value={group.code} label="Copy code" />
            {shareUrl ? <CopyButton value={shareUrl} label="Copy link" /> : null}
          </div>
        </div>

        <div className="grid gap-2 text-sm sm:grid-cols-2">
          <div>
            <span className="text-muted-foreground">Payment:</span>{" "}
            {PAYMENT_MODE_LABEL[group.paymentMode]}
          </div>
          {group.joinDeadline ? (
            <div>
              <span className="text-muted-foreground">Closes to joins:</span>{" "}
              {formatStayDate(group.joinDeadline, format)}
            </div>
          ) : null}
          {group.maxJoiners != null ? (
            <div>
              <span className="text-muted-foreground">Max joiners:</span> {group.maxJoiners}
            </div>
          ) : null}
        </div>

        {!isCancelled ? (
          <div className="space-y-2">
            <Button
              type="button"
              variant="outline"
              onClick={toggleStatus}
              disabled={statusBusy}
            >
              {group.status === "OPEN" ? (
                <>
                  <Lock className="mr-1 h-4 w-4" /> Close to new joins
                </>
              ) : (
                <>
                  <LockOpen className="mr-1 h-4 w-4" /> Reopen to new joins
                </>
              )}
            </Button>
            {statusError ? (
              <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
                {statusError}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="space-y-2">
          <p className="text-sm font-medium text-foreground">
            Joiners ({activeJoiners.length})
          </p>
          {activeJoiners.length === 0 ? (
            <p className="text-sm text-muted-foreground">No one has joined yet.</p>
          ) : (
            <ul className="divide-y rounded-md border">
              {activeJoiners.map((j) => (
                <li
                  key={j.id}
                  className="flex items-center justify-between gap-3 px-3 py-2 text-sm"
                >
                  <span className="text-foreground">
                    {j.name}
                    {j.guestCount > 1 ? (
                      <span className="text-muted-foreground"> · {j.guestCount} guests</span>
                    ) : null}
                    {!j.isMember ? (
                      <span className="text-muted-foreground"> · guest</span>
                    ) : null}
                  </span>
                  <span className="flex items-center gap-2">
                    {j.priceCents != null ? (
                      <span className="text-muted-foreground">
                        {formatCents(j.priceCents, format)}
                        {bookingMoneyReviewSuffix(j.moneyReconciliation)}
                      </span>
                    ) : null}
                    {j.status ? (
                      <Badge variant="outline" className="text-xs">
                        {bookingStatusLabel(j.status)}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-xs">
                        Awaiting Confirmation
                      </Badge>
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>

        {isOrganiserPays && !isCancelled /* nothing to settle once cancelled */ ? (
          <div className="space-y-3 rounded-md border border-border p-3">
            <p className="text-sm font-medium text-foreground">Settle the group</p>
            <WaitingJoinersNotice names={waitingJoiners.map((j) => j.name)} organiserHasPaid={settledAlready} />
            {settledAlready ? (
              <PaidGroupSummary
                amountCents={settlementCents}
                settleComplete={settleComplete}
                notPaidFor={unsettledJoiners.map((j) => j.name)}
                paysOwn={paysOwnJoiners.map((j) => j.name)}
                someoneWaits={waitingJoiners.length > 0}
              />
            ) : pendingReference ? (
              <PendingGroupInvoice
                reference={pendingReference}
                amountCents={settlementCents}
                display={invoiceDisplay}
                notOnInvoice={notOnInvoice.map((j) => j.name)}
                totalChanged={invoiceTotalChanged}
                busy={settleBusy}
                onSendUpdated={() => startSettle("internet_banking")}
                // #2919 review: every token this body may carry, not just the
                // payment reference, and this booking's own lodge.
                invoiceSentDescription={renderClientBookingMessage({
                  template: bookingMessages["groupBooking.invoiceSent.description"],
                  fallback:
                    "The organiser invoice has been emailed. The group booking stays confirmed while Xero reconciles the payment.",
                  clubTokens: messageTokens,
                  lodgeName,
                  data: { paymentReference: pendingReference },
                })}
              />
            ) : settleClientSecret && settleAmountCents != null ? (
              <div className="space-y-3">
                <p className="text-sm text-muted-foreground">
                  Combined total: <strong>{formatCents(settleAmountCents, format)}</strong>
                </p>
                {settleComplete ? (
                  <div className="flex items-start gap-2 text-success-11">
                    <Check className="h-5 w-5 shrink-0" />
                    <p className="text-sm font-medium">
                      Payment complete. Everyone you paid for is confirmed.
                    </p>
                  </div>
                ) : (
                  <StripeProvider clientSecret={settleClientSecret}>
                    <PaymentForm
                      amountCents={settleAmountCents}
                      returnUrl={settlementReturnUrl()}
                      onSuccess={() => setSettleComplete(true)}
                      onProcessing={() => void checkSettlementPayment()}
                    />
                  </StripeProvider>
                )}
              </div>
            ) : checkingPayment || settleProcessing ? (
              <SettlementPaymentStatus processingMessage={checkingPayment ? "" : settleProcessing} />
            ) : waitingJoiners.length > 0 && unsettledJoiners.length === 0 ? null : (
              <>
                {redirectFailed ? <RedirectFailedNotice /> : null}
                {group.settlement?.invoiceBlocked ? <InvoiceBlockedNotice /> : null}
                <p className="text-sm text-muted-foreground">
                  {waitingJoiners.length > 0
                    ? "Pay for everyone else's beds in one combined payment."
                    : "Pay for every joiner's beds in one combined payment."}{" "}
                  Their spots are confirmed and held while you settle.
                  {outstandingCents > 0
                    ? ` Estimated total: ${formatCents(outstandingCents, format)}.`
                    : ""}
                </p>

                {internetBankingEnabled ? (
                  <OptionCardGroup label="How would you like to pay?">
                    <OptionCard
                      selected={settleMethod === "stripe"}
                      onSelect={() => setSettleMethod("stripe")}
                      icon={CreditCard}
                      title="Card"
                    >
                      Pay now to settle the group.
                    </OptionCard>
                    <OptionCard
                      selected={settleMethod === "internet_banking"}
                      onSelect={() => setSettleMethod("internet_banking")}
                      icon={Landmark}
                      title="Internet Banking"
                    >
                      {renderClientBookingMessage({
                        template:
                          bookingMessages[
                            "groupBooking.internetBanking.description"
                          ],
                        fallback:
                          "Receive one Xero invoice by email for the organiser-settled group bookings.",
                        clubTokens: messageTokens,
                        lodgeName,
                      })}
                    </OptionCard>
                  </OptionCardGroup>
                ) : null}

                <Button onClick={() => startSettle()} disabled={settleBusy}>
                  {settleBusy
                    ? "Preparing..."
                    : internetBankingEnabled && settleMethod === "internet_banking"
                      ? "Settle by invoice (emailed)"
                      : "Settle group total"}
                </Button>
                {settleMessage ? (
                  <p className="text-sm text-muted-foreground">{settleMessage}</p>
                ) : null}
              </>
            )}
            {settleError ? (
              <div
                role="alert"
                className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive"
              >
                {settleError}
              </div>
            ) : null}
          </div>
        ) : null}

        {isCancelled ? (
          <p className="text-sm text-muted-foreground">
            This group has been cancelled and is no longer accepting joins.
          </p>
        ) : null}
      </CardContent>
    </Card>
  );
}
