"use client";

import type { AgeTier } from "@prisma/client";
import { useEffect, useState } from "react";
import { CheckCircle2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import type { ClubIdentity } from "@/config/club-identity-types";
import { useAgeTierOptions } from "@/lib/use-age-tier-options";
import { useClubTime } from "@/components/club-time-provider";
import { formatCents } from "@/lib/utils";
import { useClubFormat } from "@/components/club-format-provider";
import { NoAdultDatesBox } from "@/components/group-booking/no-adult-dates";
import { LodgeNotSetUpNotice } from "@/components/lodge-not-set-up-notice";
import { isLodgeSetUpForBookings } from "@/lib/lodge-booking-readiness";

interface RequestGuest {
  firstName: string;
  lastName: string;
  ageTier: AgeTier;
}

function emptyGuest(): RequestGuest {
  return { firstName: "", lastName: "", ageTier: "ADULT" };
}

type Quote = { indicativePriceCents: number | null; uncoveredNights: string[] };
type QuoteAnswer = Quote & { requestJson: string };
const NO_ANSWER: Quote = { indicativePriceCents: null, uncoveredNights: [] };

/** One answer from the quote route. A refusal or a lost connection says nothing. */
async function readQuote(requestJson: string): Promise<Quote> {
  try {
    const res = await fetch("/api/booking-requests/quote", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: requestJson,
    });
    if (!res.ok) return NO_ANSWER;
    const data = await res.json();
    return {
      indicativePriceCents: data.indicativePriceCents ?? null,
      uncoveredNights: Array.isArray(data.uncoveredNights) ? data.uncoveredNights : [],
    };
  } catch {
    return NO_ANSWER;
  }
}

/**
 * What the server says of the party as it is typed: an indicative price, when the club
 * shows one, and the nights a child has no adult (`INV-HOST-061`), which are shown and
 * never stop the request. Asked with prices hidden too, for the nights.
 */
function useBookingRequestQuote({ ready, checkIn, checkOut, guests, lodgeId }: {
  ready: boolean;
  checkIn: string;
  checkOut: string;
  guests: readonly RequestGuest[];
  lodgeId: string | undefined;
}) {
  // Keyed on the request as it is sent, not the array identity: the guest list is a fresh
  // filter result every render, so using it directly would re-arm the debounce timer on
  // unrelated re-renders.
  const requestJson = ready ? JSON.stringify({ checkIn, checkOut, guests, lodgeId }) : null;
  // The answer is kept with the request it answers. Once the form has changed it is about
  // an earlier party, so its price and its nights both go at once.
  const [answer, setAnswer] = useState<QuoteAnswer | null>(null);

  useEffect(() => {
    if (requestJson === null) return;
    let current = true;
    const timer = setTimeout(async () => {
      const received = await readQuote(requestJson);
      // A late reply about an earlier party is dropped.
      if (current) setAnswer({ requestJson, ...received });
    }, 400);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [requestJson]);

  const shown = answer !== null && answer.requestJson === requestJson ? answer : NO_ANSWER;
  return {
    indicativePriceCents: shown.indicativePriceCents,
    uncoveredNights: shown.uncoveredNights,
    quoteLoading: requestJson !== null && shown === NO_ANSWER,
  };
}

/**
 * The public booking-request (request to book / request for price) form.
 *
 * Extracted from the former `(public)/booking-requests/page.tsx` so it can render
 * both as that route's body AND as the {{booking-requests}} content token
 * (static → dynamic migration). It takes `club` as a PROP rather than reading
 * `useClubIdentity()`, mirroring ContactPageClient/JoinApplyPageClient: that keeps
 * it renderable by `EmbeddedPageContentParts` in either public route group,
 * including the `(website)` group which has no ClubIdentityProvider. The
 * DB-resolved default lodge capacity is injected into `club.lodgeCapacity` by the
 * resolving server page, so the guest cap tracks the real lodge, never the static
 * fallback (#1982 R1).
 */
export function BookingRequestForm({ club }: { club: ClubIdentity }) {
  const format = useClubFormat();
  const ageTierOptions = useAgeTierOptions();
  /*
    THE EARLIEST SELECTABLE LODGE NIGHT IS THE CLUB'S TODAY (CT-4, #2870; epic
    #2988; INV-CONFIG-002).

    It must be the club's day and not this browser's: a parent filling this in
    from Sydney or from London would otherwise be offered a first night the
    server behind `/api/booking-requests` — which resolves "today" against the
    club — then refuses, and #2682 already fixed the same defect once when the
    bound was the UTC day. The zone is now the PERSISTED
    `ClubTimeSettings.timeZone`, reaching this browser as data through
    `ClubTimeProvider`, where it used to be `APP_TIME_ZONE`: the container's
    `TZ`, which is the club's zone only by accident. Same shape, same answer on
    every deployment today; only the authority moved.
  */
  const clubTime = useClubTime();
  const [contactFirstName, setContactFirstName] = useState("");
  const [contactLastName, setContactLastName] = useState("");
  const [contactEmail, setContactEmail] = useState("");
  const [contactPhone, setContactPhone] = useState("");
  const [message, setMessage] = useState("");
  const [checkIn, setCheckIn] = useState("");
  const [checkOut, setCheckOut] = useState("");
  const [guests, setGuests] = useState<RequestGuest[]>([emptyGuest()]);
  // Active lodges from the public settings endpoint; empty for a
  // single-lodge club, so no lodge copy renders (ADR-002).
  const [lodges, setLodges] = useState<
    Array<{ id: string; name: string; capacity: number }>
  >([]);
  const [lodgeId, setLodgeId] = useState("");
  // Other/partner lodges the requester can say they belong to (#2749). Defaults
  // to "" — the "No" option — which is left blank for backwards compatibility.
  const [otherLodges, setOtherLodges] = useState<
    Array<{ id: string; name: string; label: string }>
  >([]);
  const [otherLodgeId, setOtherLodgeId] = useState("");
  // The DB-resolved default-lodge capacity, from the same settings endpoint. See
  // the `effectiveCapacity` note below for why the prop alone is not enough.
  const [defaultLodgeCapacity, setDefaultLodgeCapacity] = useState<number | null>(
    null,
  );
  const [showPricing, setShowPricing] = useState<boolean | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    fetch("/api/booking-requests/settings")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        setShowPricing(Boolean(data?.showPricingToNonMembers));
        setLodges(Array.isArray(data?.lodges) ? data.lodges : []);
        setOtherLodges(Array.isArray(data?.otherLodges) ? data.otherLodges : []);
        if (typeof data?.defaultLodgeCapacity === "number") {
          setDefaultLodgeCapacity(data.defaultLodgeCapacity);
        }
      })
      .catch(() => setShowPricing(false));
  }, []);

  const validGuests = guests.filter((g) => g.firstName.trim() && g.lastName.trim());
  const datesValid = Boolean(checkIn && checkOut && checkOut > checkIn);
  const lodgeChoiceRequired = lodges.length >= 2;
  // Cap guests against the chosen lodge; fall back to the DEFAULT lodge for
  // single-lodge clubs. The server re-validates per lodge regardless.
  //
  // Three sources in strict order, and the middle one is the fix (#2818
  // decision 7): the chosen lodge, then the DB-resolved default capacity from
  // the settings endpoint, then the `club` prop. The prop is only correct on the
  // dedicated page, which spreads the real figure over the club identity before
  // rendering; the `{{booking-requests}}` embed on an ordinary CMS page and the
  // 404 page both pass the identity WITHOUT that spread, so the prop is the
  // static fallback of 20 there — the #1982 R1 regression, reintroduced on the
  // paths nobody was looking at. Preferring the fetched value makes every render
  // path right, and keeps the prop as the first-frame value until the fetch
  // lands.
  const selectedLodge = lodges.find((lodge) => lodge.id === lodgeId) ?? null;
  const effectiveCapacity =
    selectedLodge?.capacity ?? defaultLodgeCapacity ?? club.lodgeCapacity;
  // #3407: a lodge with no capacity quotes no "/0 max"; it says it is not set
  // up yet, and the request cannot be sent (the server would refuse it).
  const lodgeNotSetUp = !isLodgeSetUpForBookings(effectiveCapacity);

  const { indicativePriceCents, uncoveredNights, quoteLoading } = useBookingRequestQuote({
    // Not until the settings have said whether there is a lodge to choose.
    ready: showPricing !== null && datesValid && validGuests.length > 0 && (!lodgeChoiceRequired || Boolean(lodgeId)),
    checkIn,
    checkOut,
    guests: validGuests,
    lodgeId: lodgeChoiceRequired ? lodgeId : undefined,
  });

  function updateGuest(index: number, field: keyof RequestGuest, value: string) {
    setGuests((prev) => prev.map((g, i) => (i === index ? { ...g, [field]: value } : g)));
  }

  function addGuest() {
    if (guests.length >= effectiveCapacity) return;
    setGuests((prev) => [...prev, emptyGuest()]);
  }

  function removeGuest(index: number) {
    setGuests((prev) => prev.filter((_, i) => i !== index));
  }

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setError("");

    if (lodgeChoiceRequired && !lodgeId) {
      setError("Please choose a lodge.");
      return;
    }
    if (!datesValid) {
      setError("Check-out must be after check-in.");
      return;
    }
    if (validGuests.length === 0) {
      setError("Please add at least one guest with a name.");
      return;
    }

    setSubmitting(true);
    try {
      const res = await fetch("/api/booking-requests", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contactFirstName,
          contactLastName,
          contactEmail,
          contactPhone: contactPhone || undefined,
          checkIn,
          checkOut,
          lodgeId: lodgeChoiceRequired ? lodgeId : undefined,
          otherLodgeId: otherLodgeId || undefined,
          guests: validGuests,
          message: message || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Unable to submit your booking request right now.");
      }
      setSubmitted(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Unable to submit your booking request right now.");
    } finally {
      setSubmitting(false);
    }
  }

  if (submitted) {
    return (
      <Card className="w-full max-w-2xl">
        <CardHeader>
          {/* Embeddable both as /booking-requests' body AND via the
              {{booking-requests}} token on any published CMS page, so this
              card's position in the outline varies by caller. */}
          <CardTitle headingLevel="none">Request Sent</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-2 text-success-11">
            <CheckCircle2 className="h-6 w-6 shrink-0" />
            <p className="font-medium">Thanks, {contactFirstName} — almost there.</p>
          </div>
          <p className="text-sm text-muted-foreground">
            We&apos;ve sent a confirmation email to {contactEmail}. Please open the link inside
            and press Confirm my email — once confirmed, your request will join our review
            queue and {selectedLodge?.name ?? club.lodgeName} will be in touch with pricing and
            a payment link.
          </p>
        </CardContent>
      </Card>
    );
  }

  const formTitle = showPricing ? "Request to Book" : "Request for Price";

  return (
    <Card id="bookingRequestForm" className="w-full max-w-2xl">
      <CardHeader>
        {/* Same embed-anywhere reasoning as "Request Sent" above. */}
        <CardTitle headingLevel="none">{formTitle}</CardTitle>
        <CardDescription>
          Request a stay at {club.lodgeName} without creating an account. We&apos;ll email you to
          confirm your address, then review and price your request.
        </CardDescription>
      </CardHeader>
      <CardContent>
        <form onSubmit={handleSubmit} className="space-y-6">
          {error ? (
            <div
              role="alert"
              className="rounded-md bg-destructive/10 px-4 py-3 text-sm text-destructive"
            >
              {error}
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="contactFirstName">First name</Label>
              <Input
                id="contactFirstName"
                value={contactFirstName}
                onChange={(e) => setContactFirstName(e.target.value)}
                required
                maxLength={100}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="contactLastName">Last name</Label>
              <Input
                id="contactLastName"
                value={contactLastName}
                onChange={(e) => setContactLastName(e.target.value)}
                required
                maxLength={100}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="contactEmail">Email</Label>
              <Input
                id="contactEmail"
                type="email"
                value={contactEmail}
                onChange={(e) => setContactEmail(e.target.value)}
                required
                maxLength={200}
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="contactPhone">Phone (optional)</Label>
              <Input
                id="contactPhone"
                value={contactPhone}
                onChange={(e) => setContactPhone(e.target.value)}
                maxLength={30}
              />
            </div>
          </div>

          {lodgeChoiceRequired ? (
            <div className="space-y-1">
              <Label htmlFor="lodgeId">Which lodge?</Label>
              <select
                id="lodgeId"
                value={lodgeId}
                onChange={(e) => setLodgeId(e.target.value)}
                required
                className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors"
              >
                <option value="" disabled>
                  Choose a lodge
                </option>
                {lodges.map((lodge) => (
                  <option key={lodge.id} value={lodge.id}>
                    {lodge.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div className="grid gap-4 sm:grid-cols-2">
            <div className="space-y-1">
              <Label htmlFor="checkIn">Check-in</Label>
              <Input
                id="checkIn"
                type="date"
                value={checkIn}
                min={clubTime.today()}
                onChange={(e) => setCheckIn(e.target.value)}
                required
              />
            </div>
            <div className="space-y-1">
              <Label htmlFor="checkOut">Check-out</Label>
              <Input
                id="checkOut"
                type="date"
                value={checkOut}
                min={checkIn || clubTime.today()}
                onChange={(e) => setCheckOut(e.target.value)}
                required
              />
            </div>
          </div>

          {otherLodges.length > 0 ? (
            <div className="space-y-1">
              <Label htmlFor="otherLodgeId">
                Are you a member of another lodge?
              </Label>
              <select
                id="otherLodgeId"
                value={otherLodgeId}
                onChange={(e) => setOtherLodgeId(e.target.value)}
                className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors"
              >
                <option value="">No</option>
                {otherLodges.map((lodge) => (
                  <option key={lodge.id} value={lodge.id}>
                    {lodge.label}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold">
                Guests{lodgeNotSetUp ? null : ` (${guests.length}/${effectiveCapacity} max)`}
              </h3>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={addGuest}
                disabled={guests.length >= effectiveCapacity}
              >
                + Add Guest
              </Button>
            </div>

            {guests.map((guest, index) => (
              <div key={index} className="grid gap-3 rounded-lg border p-3 sm:grid-cols-[1fr_1fr_1fr_auto]">
                <div className="space-y-1">
                  <Label htmlFor={`guest-${index}-firstName`}>First name</Label>
                  <Input
                    id={`guest-${index}-firstName`}
                    value={guest.firstName}
                    onChange={(e) => updateGuest(index, "firstName", e.target.value)}
                    maxLength={100}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`guest-${index}-lastName`}>Last name</Label>
                  <Input
                    id={`guest-${index}-lastName`}
                    value={guest.lastName}
                    onChange={(e) => updateGuest(index, "lastName", e.target.value)}
                    maxLength={100}
                  />
                </div>
                <div className="space-y-1">
                  <Label htmlFor={`guest-${index}-ageTier`}>Age category</Label>
                  <select
                    id={`guest-${index}-ageTier`}
                    value={guest.ageTier}
                    onChange={(e) => updateGuest(index, "ageTier", e.target.value)}
                    className="flex h-9 w-full rounded-md border border-input bg-transparent px-3 py-1 text-sm shadow-sm transition-colors"
                  >
                    {ageTierOptions.map((option) => (
                      <option key={option.tier} value={option.tier}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="flex items-end">
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    onClick={() => removeGuest(index)}
                    disabled={guests.length <= 1}
                    className="text-danger-11 hover:text-danger-11"
                  >
                    Remove
                  </Button>
                </div>
              </div>
            ))}
          </div>

          {showPricing ? (
            <div className="rounded-md border bg-muted p-3 text-sm text-muted-foreground">
              {quoteLoading ? (
                "Calculating indicative price..."
              ) : indicativePriceCents != null ? (
                <p>
                  Indicative price: <span className="font-semibold">{formatCents(indicativePriceCents, format)}</span>
                  {" "}— the final price will be confirmed by the club.
                </p>
              ) : (
                <p>Enter your dates and guests to see an indicative price.</p>
              )}
            </div>
          ) : null}

          <div className="space-y-1">
            <Label htmlFor="message">Message (optional)</Label>
            <Textarea
              id="message"
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={1000}
              placeholder="Anything else we should know about your stay?"
            />
          </div>

          {/* Always here, so a screen reader announces the dates when they arrive. */}
          <div role="status" className={uncoveredNights.length > 0 ? undefined : "sr-only"}>
            {uncoveredNights.length > 0 ? (
              <NoAdultDatesBox nights={uncoveredNights}>
                <p>You can still send this request. The club will look at it before approving.</p>
              </NoAdultDatesBox>
            ) : null}
          </div>

          <LodgeNotSetUpNotice show={lodgeNotSetUp} />
          <Button type="submit" disabled={submitting || lodgeNotSetUp} className="w-full sm:w-auto">
            {submitting ? "Submitting..." : showPricing ? "Request to Book" : "Request for Price"}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
