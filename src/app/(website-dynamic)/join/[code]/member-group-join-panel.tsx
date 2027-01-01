"use client";

import type { AgeTier } from "@prisma/client";
import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { CheckCircle2, Clock, CreditCard, Info, Landmark } from "lucide-react";
import { OptionCard, OptionCardGroup } from "@/components/ui/option-card";
import { Button } from "@/components/ui/button";
import {
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
} from "@/components/ui/card";
import {
  getFamilyMemberBookingActionLabel,
  getFamilyMemberBookingBlockMessage,
  type BookingFamilyMember,
} from "@/lib/family-booking";
import { buildInternetBankingPaymentReference } from "@/lib/booking-payment-methods";
import {
  renderClientBookingMessage,
  type BookingMessageClubTokens,
} from "@/lib/booking-message-definitions";
import {
  formatStayDateOrNull,
} from "@/lib/club-time";
import { useClubFormat } from "@/components/club-format-provider";
import { scrollToError } from "@/hooks/use-scroll-to-feedback";
import { NightsNowCovered } from "@/components/draft-review-request";
import { UncoveredNightsQuestion } from "@/components/uncovered-nights-question";
import { supervisionNightsCovered, uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";
import type { GroupBookingSummaryResponse } from "@/lib/group-booking-summary-response";

type PaymentMethod = "stripe" | "internet_banking";

/**
 * What the summary route sends: the shared, derived type (#3672 review), so a
 * field the route stops sending fails to compile here rather than reading as
 * `undefined` in the browser.
 */
type GroupSummary = GroupBookingSummaryResponse;

interface FamilyMember extends BookingFamilyMember {
  id: string;
  firstName: string;
  lastName: string;
  ageTier: AgeTier;
}

/** Who pays, and when. Not said while an officer has to decide first (`INV-HOST-060`). */
function paymentPromise(summary: GroupSummary): string {
  if (summary.joinerPaymentMode === "ORGANISER_PAYS") {
    return ` ${summary.organiserFirstName} is paying for the group, so you won't be charged.`;
  }
  return summary.paymentMode === "ORGANISER_PAYS"
    ? ` ${summary.organiserFirstName} has already paid for the group, so you'll pay for your own beds after joining.`
    : " You'll be taken to pay for your beds after joining.";
}

/** The join waits: whoever pays, nothing is paid or invoiced until an officer approves it (`INV-HOST-060`). */
function SentToOfficer({ onViewBookings }: { onViewBookings: () => void }) {
  const sent = useRef<HTMLDivElement>(null);
  // It replaces the button that was pressed, so it takes the focus that button had.
  useEffect(() => scrollToError(sent, { block: "center" }), []);
  return (
    <div ref={sent} tabIndex={-1} className="space-y-3 outline-none">
      <div className="flex items-center gap-2 text-info-11">
        <Clock className="h-6 w-6 shrink-0" />
        <p className="font-medium">Sent to an officer</p>
      </div>
      <p className="text-sm text-muted-foreground">
        Your beds are held while a Booking Officer looks at the nights with no adult. There is
        nothing to pay yet. We&apos;ll email you when they decide. If you pay for your own place,
        you choose how to pay after that.
      </p>
      <Button variant="outline" onClick={onViewBookings}>
        View my bookings
      </Button>
    </div>
  );
}

/**
 * Logged-in member self-add for a group booking. Mirrors the family quick-add on
 * the book page: the member picks themselves and any bookable family members and
 * POSTs to the authenticated /join endpoint. Non-member friends still use the
 * public request form (GroupJoinPageClient); this panel only adds members.
 *
 * It reads no client session context (neither public layout has a SessionProvider)
 * — the server component renders it only for a logged-in visitor, and the join +
 * family fetches ride the session cookie.
 */
export function MemberGroupJoinPanel({
  code,
}: {
  code: string;
}) {
  const format = useClubFormat();
  const router = useRouter();

  const [summary, setSummary] = useState<GroupSummary | null>(null);
  const [familyMembers, setFamilyMembers] = useState<FamilyMember[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  // #3672: whether the organiser pays for the place just created — the
  // server's answer, decided under its lock, not the summary read earlier.
  const [joinedOrganiserSettled, setJoinedOrganiserSettled] = useState(false);
  // `INV-HOST-060`: a child's nights with no adult, until the party changes, and the
  // joiner's reason; then whether an officer has the booking to decide.
  const [uncovered, setUncovered] = useState<UncoveredChildNights[] | null>(null);
  const [reason, setReason] = useState("");
  const [nowCovered, setNowCovered] = useState("");
  // The question disables the button just pressed, so keyboard focus moves to it.
  const question = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (uncovered) scrollToError(question, { block: "center" });
  }, [uncovered]);
  const [waitsForOfficer, setWaitsForOfficer] = useState(false);
  const [error, setError] = useState("");
  const [internetBankingEnabled, setInternetBankingEnabled] = useState(false);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>("stripe");
  const [ibReference, setIbReference] = useState<string | null>(null);
  const [bookingMessages, setBookingMessages] = useState<Record<string, string>>({});
  // #2919 review: what this panel's message tokens resolve to. Without them an
  // operator's {{CLUB_LODGE_NAME}} reached the joiner as literal braces.
  const [messageTokens, setMessageTokens] =
    useState<BookingMessageClubTokens | null>(null);

  useEffect(() => {
    let cancelled = false;
    Promise.all([
      fetch(`/api/group-bookings/${encodeURIComponent(code)}`).then(async (res) =>
        res.ok ? ((await res.json()) as GroupSummary) : null
      ),
      fetch("/api/members/family")
        .then((res) => (res.ok ? res.json() : { familyMembers: [] }))
        .then((data) => (data.familyMembers || []) as FamilyMember[])
        .catch(() => [] as FamilyMember[]),
    ])
      .then(([summaryData, family]) => {
        if (cancelled) return;
        if (!summaryData) {
          setNotFound(true);
          return;
        }
        setSummary(summaryData);
        setFamilyMembers(family);
        // Pre-select the member themselves (the common self-add case).
        const self = family.find((fm) => fm.relationship === "self");
        if (self && self.canBeBooked !== false) {
          setSelectedIds(new Set([self.id]));
        }
      })
      .catch(() => {
        if (!cancelled) setNotFound(true);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [code]);

  // Internet Banking is an optional module; only offer it when it's on.
  useEffect(() => {
    const params = new URLSearchParams();
    if (summary?.checkIn) {
      params.set("checkIn", summary.checkIn.slice(0, 10));
    }
    const query = params.toString();
    fetch(`/api/payments/options${query ? `?${query}` : ""}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((data) =>
        setInternetBankingEnabled(
          Boolean(data?.methods?.internetBanking?.enabled)
        )
      )
      .catch(() => setInternetBankingEnabled(false));
  }, [summary?.checkIn]);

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

  function toggle(id: string) {
    setError("");
    setUncovered(null);
    setReason("");
    setNowCovered("");
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  const selectedMembers = familyMembers.filter((fm) => selectedIds.has(fm.id));
  const canSubmit = selectedMembers.length > 0 && !submitting && (!uncovered || reason.trim() !== "");
  // The payment-method choice only applies when the joiner pays for their own
  // beds (EACH_PAYS_OWN) and the Internet Banking module is on.
  // Not while a child's nights are asked about: that join is paid only once approved.
  const showPaymentMethodChoice =
    summary?.joinerPaymentMode === "EACH_PAYS_OWN" && internetBankingEnabled && !uncovered;

  async function submit() {
    setSubmitting(true);
    setError("");
    setNowCovered("");
    const usingInternetBanking =
      showPaymentMethodChoice && paymentMethod === "internet_banking";
    try {
      const res = await fetch(
        `/api/group-bookings/${encodeURIComponent(code)}/join`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            guests: selectedMembers.map((fm) => ({
              firstName: fm.firstName,
              lastName: fm.lastName,
              ageTier: fm.ageTier,
              isMember: true,
              memberId: fm.id,
            })),
            paymentMethod: usingInternetBanking ? "internet_banking" : "stripe",
            ...(uncovered ? { adultSupervisionReason: reason.trim() } : {}),
          }),
        }
      );
      const data = await res.json().catch(() => ({}));
      const nights = uncoveredChildrenAsked(res.status, data);
      if (nights) {
        setUncovered(nights);
        return;
      }
      if (supervisionNightsCovered(res.status, data)) {
        setUncovered(null);
        setNowCovered(data.error);
        return;
      }
      if (!res.ok) {
        throw new Error(data.error || "Unable to join right now.");
      }
      // Before the payment answers below: nothing is paid or invoiced until an
      // officer approves it, whoever pays and however.
      if (data.status === "AWAITING_REVIEW") {
        setWaitsForOfficer(true);
        setSubmitted(true);
        return;
      }
      // Internet Banking: the Xero invoice is emailed; confirm in place with the
      // payment reference instead of opening the card flow.
      if (usingInternetBanking && data.bookingId) {
        setIbReference(buildInternetBankingPaymentReference(data.bookingId));
        setSubmitted(true);
        return;
      }
      // EACH_PAYS_OWN card joiners owe for their beds — send them to the booking
      // to pay. ORGANISER_PAYS (and $0) joins are done, so confirm in place.
      if (data.requiresPayment && data.bookingId) {
        router.push(`/bookings/${data.bookingId}`);
        return;
      }
      setJoinedOrganiserSettled(data.organiserSettled === true);
      setSubmitted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to join right now.");
    } finally {
      setSubmitting(false);
    }
  }

  if (loading) {
    return (
      <div className="mx-auto flex min-h-[60vh] max-w-lg items-center justify-center p-4">
        <Card className="w-full">
          {/* No visible title while loading, but the page still needs its one
              h1 in every render state (#4951). */}
          <h1 className="sr-only">Join a group booking</h1>
          <CardContent className="py-8 text-center text-muted-foreground">
            Loading...
          </CardContent>
        </Card>
      </div>
    );
  }

  if (notFound || !summary) {
    return (
      <div className="mx-auto flex min-h-[60vh] max-w-lg items-center justify-center p-4">
        <Card className="w-full">
          <CardHeader>
            {/* The page (join/[code]/page.tsx) has no h1 in any render state;
                this card is the whole page here. */}
            <CardTitle headingLevel={1}>Group booking not found</CardTitle>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            We couldn&apos;t find a group booking for this link. Please check you copied the whole
            link from the organiser, or ask them to share it again.
          </CardContent>
        </Card>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-lg p-4">
      <Card>
        <CardHeader>
          {/* Same reasoning as "Group booking not found" above — the page has
              no h1 of its own in any render state. */}
          <CardTitle headingLevel={1}>
            Join {summary.organiserFirstName}&apos;s group at {summary.lodgeName}
          </CardTitle>
          <CardDescription>
            {formatStayDateOrNull(summary.checkIn, format) ?? summary.checkIn} to {formatStayDateOrNull(summary.checkOut, format) ?? summary.checkOut}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-5">
          {!summary.isJoinable ? (
            <div className="flex items-start gap-2 rounded-md border border-warning-6 bg-warning-3 px-3 py-2 text-sm text-warning-11">
              <Info className="h-5 w-5 shrink-0" />
              <p>
                This group is no longer accepting new joiners
                {summary.joinDeadline
                  ? ` (the deadline was ${formatStayDateOrNull(summary.joinDeadline, format) ?? summary.joinDeadline})`
                  : ""}
                . Please contact the organiser if you think this is a mistake.
              </p>
            </div>
          ) : submitted && waitsForOfficer ? (
            <SentToOfficer onViewBookings={() => router.push("/bookings")} />
          ) : submitted ? (
            <div className="space-y-3">
              <div className="flex items-center gap-2 text-success-11">
                <CheckCircle2 className="h-6 w-6 shrink-0" />
                <p className="font-medium">You&apos;re in!</p>
              </div>
              {ibReference ? (
                <>
                  <p className="text-sm text-muted-foreground">
                    {/* #2919 review: every token this body may carry, with the
                        group's OWN lodge standing in for CLUB_LODGE_NAME. */}
                    {renderClientBookingMessage({
                      template:
                        bookingMessages["paymentLink.internetBanking.description"],
                      fallback:
                        "Use reference {{paymentReference}} when making a direct transfer. The booking will be confirmed after the Xero invoice payment is reconciled.",
                      clubTokens: messageTokens,
                      lodgeName: summary.lodgeName,
                      data: { paymentReference: ibReference },
                    })}
                  </p>
                  <div className="rounded-md border border-border p-3 text-sm">
                    <p className="font-medium text-foreground">Payment reference</p>
                    <p className="mt-1 font-mono text-foreground">{ibReference}</p>
                  </div>
                </>
              ) : (
                <p className="text-sm text-muted-foreground">
                  {joinedOrganiserSettled
                    ? `${summary.organiserFirstName} is settling the beds for this group, so there's nothing more to pay. We've added you to the group.`
                    : "You've been added to the group."}
                </p>
              )}
              <Button variant="outline" onClick={() => router.push("/bookings")}>
                View my bookings
              </Button>
            </div>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">
                Add yourself and your family to {summary.organiserFirstName}&apos;s group.
                {uncovered ? null : paymentPromise(summary)}
              </p>

              <div className="space-y-2">
                <p className="text-sm font-medium text-muted-foreground">Who is coming?</p>
                <div className="grid gap-2">
                  {familyMembers.map((fm) => {
                    const selected = selectedIds.has(fm.id);
                    const blocked = fm.canBeBooked === false;
                    const label =
                      fm.relationship === "self"
                        ? `${fm.firstName} ${fm.lastName} (You)`
                        : `${fm.firstName} ${fm.lastName} (${fm.ageTier})`;
                    const blockMessage = getFamilyMemberBookingBlockMessage(fm);
                    const actionLabel = getFamilyMemberBookingActionLabel(fm);
                    return (
                      <div
                        key={fm.id}
                        className={blocked ? "rounded-md border border-warning-6 bg-warning-3 p-3" : ""}
                      >
                        <Button
                          type="button"
                          variant={selected ? "default" : "outline"}
                          size="sm"
                          disabled={blocked || submitting}
                          onClick={() => toggle(fm.id)}
                          className="w-full justify-start"
                        >
                          {selected ? "✓ " : "+ "}
                          {label}
                        </Button>
                        {blocked && blockMessage && (
                          <p className="mt-2 text-sm text-warning-11">{blockMessage}</p>
                        )}
                        {blocked && actionLabel && (
                          <p className="mt-1 text-xs font-medium text-warning-11">{actionLabel}</p>
                        )}
                      </div>
                    );
                  })}
                </div>
                <p className="text-xs text-muted-foreground">
                  Bringing a non-member friend? They can join with the same link without signing in.
                </p>
              </div>

              {showPaymentMethodChoice ? (
                <OptionCardGroup label="How would you like to pay?">
                  <OptionCard
                    selected={paymentMethod === "stripe"}
                    onSelect={() => setPaymentMethod("stripe")}
                    icon={CreditCard}
                    title="Card"
                  >
                    {/* #2919 review: a template like every other body here
                        — render it, do not print it. */}
                    {renderClientBookingMessage({
                      template:
                        bookingMessages["booking.payment.card.description"],
                      fallback: "Pay now and secure the booking immediately.",
                      clubTokens: messageTokens,
                      lodgeName: summary.lodgeName,
                    })}
                  </OptionCard>
                  <OptionCard
                    selected={paymentMethod === "internet_banking"}
                    onSelect={() => setPaymentMethod("internet_banking")}
                    icon={Landmark}
                    title="Internet Banking"
                  >
                    {renderClientBookingMessage({
                      template:
                        bookingMessages[
                          "booking.payment.internetBanking.description"
                        ],
                      fallback: "Receive a Xero invoice by email.",
                      clubTokens: messageTokens,
                      lodgeName: summary.lodgeName,
                    })}
                  </OptionCard>
                </OptionCardGroup>
              ) : null}

              {uncovered ? (
                <div ref={question} tabIndex={-1} role="group" aria-label="Nights with no adult" className="outline-none">
                  <UncoveredNightsQuestion
                    id="group-join-review"
                    childNights={uncovered}
                    explanation="You can add an adult who is coming too. Or say why, and a Booking Officer will decide. Your beds are held meanwhile and nothing is paid until they approve it."
                    reasonLabel="How will the child be looked after on those nights?"
                    reason={reason}
                    onReasonChange={setReason}
                    disabled={submitting}
                  />
                </div>
              ) : null}
              {nowCovered ? <NightsNowCovered message={nowCovered} /> : null}

              {error ? (
                <div className="rounded-md bg-destructive/10 px-3 py-2 text-sm text-destructive">
                  {error}
                </div>
              ) : null}

              <Button onClick={submit} disabled={!canSubmit} className="w-full">
                {submitting
                  ? uncovered ? "Sending..." : "Joining..."
                  : uncovered
                    ? "Send to an officer"
                  : summary.joinerPaymentMode === "ORGANISER_PAYS"
                    ? "Join group"
                    : showPaymentMethodChoice && paymentMethod === "internet_banking"
                      ? "Join (invoice by email)"
                      : "Join and pay"}
              </Button>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
