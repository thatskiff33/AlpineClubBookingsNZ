"use client";

import { useEffect, useEffectEvent, useState } from "react";
import { useRouter } from "next/navigation";
import { type BookingPaymentMode } from "@/lib/booking-payment-flow";
import BookingPaymentWrapper from "@/components/stripe/BookingPaymentWrapper";
import { DraftReviewRequest, NightsNowCovered } from "@/components/draft-review-request";
import { Button } from "@/components/ui/button";
import type { UncoveredChildNights } from "@/lib/adult-supervision-question";
import { EARLIER_PAYMENT_GOING_BACK } from "@/lib/payment-recovery-contract";
import { hasStripeReturn } from "@/lib/stripe-return";

interface BookingPaymentSectionProps {
  bookingId: string;
  /** Who has agreed to come. A question asked before it changed goes; an open payment form stays (`INV-HOST-059`). */
  consentKey?: string;
  amountCents: number;
  paymentMode: BookingPaymentMode;
  showOnMount?: boolean;
  gateDescription?: string;
  gateCtaLabel?: string;
}

/** Keyed by its page on the party, dates and price, so a question asked before an edit goes. */
export function BookingPaymentSection({
  bookingId,
  consentKey,
  amountCents,
  paymentMode,
  showOnMount = true,
  gateDescription,
  gateCtaLabel = "Continue to Payment",
}: BookingPaymentSectionProps) {
  const router = useRouter();
  const [isOpen, setIsOpen] = useState(showOnMount);
  /** The nights with no adult the pay step asked about (`INV-HOST-058`). */
  const [uncovered, setUncovered] = useState<UncoveredChildNights[] | null>(null);
  /** #4300: an earlier payment is going back to the card, said above the question. */
  const [goingBack, setGoingBack] = useState(false);
  const [covered, setCovered] = useState("");
  // A draft goes back to its button: only a press moves it on to payment.
  const dropQuestion = useEffectEvent(() => {
    if (!uncovered) return;
    setUncovered(null);
    setIsOpen(showOnMount);
  });
  useEffect(() => dropQuestion(), [consentKey]);
  /** The payer pressed Continue; a section that opens with the page never takes focus. */
  const [pressed, setPressed] = useState(false);
  // ALP-569: a payer back from a redirect method is not asked to continue
  // again; the payment section opens and reads the return.
  useEffect(() => {
    if (hasStripeReturn("booking")) setIsOpen(true);
  }, []);

  if (!isOpen) {
    return (
      <div className="space-y-4 rounded-md border border-info-6 bg-info-3 p-4 text-sm text-info-11">
        <p>
          {gateDescription ??
            "This booking is still a draft. Review the details above, then continue when you're ready to confirm and pay."}
        </p>
        <Button type="button" onClick={() => { setPressed(true); setIsOpen(true); }}>
          {gateCtaLabel}
        </Button>
      </div>
    );
  }

  // Only the booking's owner is shown the payment step.
  if (uncovered) {
    return (
      <div className="space-y-4">
        {goingBack && <p className="rounded-md bg-muted px-3 py-2 text-sm text-foreground">{EARLIER_PAYMENT_GOING_BACK}</p>}
        <DraftReviewRequest
          bookingId={bookingId}
          audience="member"
          childNights={uncovered}
          takesFocus={pressed}
          onNightsCovered={(message) => { setUncovered(null); setCovered(message); }}
        />
      </div>
    );
  }

  return (
    <div className="space-y-4">
      {covered && <NightsNowCovered message={covered} />}
      <BookingPaymentWrapper
        bookingId={bookingId}
        amountCents={amountCents}
        paymentMode={paymentMode}
        onPaymentComplete={() => router.refresh()}
        onUncoveredNights={(childNights, earlierPaymentGoingBack) => { setCovered(""); setGoingBack(earlierPaymentGoingBack); setUncovered(childNights); }}
      />
    </div>
  );
}
