BEGIN;

-- Ledger M6b (#4518): the capture of a group organiser's receipt and of a refund
-- that has no refund row, so an organiser child's refund can be funded, reserved
-- and answered exactly. Two functions are replaced; no table, column or row changes.
--
-- A receipt with no PaymentTransaction (the group receipt's line for one joiner, or
-- the receipt of a card payment that lost its group) is a PROVIDER_FACT source. Its
-- capture is the payment intent its own immutable line keeps as evidence. A refund
-- with no PaymentRefund (the refund of such a losing payment) reads its line the same
-- way. Every other source reads exactly as before, and nothing is matched by amount
-- or time. A reservation's "paymentTransactionId" holds the receipt's source id.
--
-- The replaced bodies are those of 20261210080000_member_money_applications.

CREATE OR REPLACE FUNCTION member_money_application_state(booking_id text) RETURNS jsonb
LANGUAGE sql STABLE SET search_path = pg_catalog, public AS $$
WITH sources AS (
  SELECT l.id, s."sourceKind", l.account, l.side, l."amountCents", l."debtorKind", l."memberId", l."organisationId",
    j.currency, l."bookingId", l."obligationId",
    CASE WHEN s."sourceKind" = 'PAYMENT' THEN p."stripePaymentIntentId"
      WHEN s."sourceKind" = 'PROVIDER_FACT' THEN l.evidence->>'stripePaymentIntentId'
      WHEN s."sourceKind" = 'REFUND' AND r.id IS NULL THEN l.evidence->>'paymentIntentId'
      WHEN s."sourceKind" = 'REFUND' THEN r."stripePaymentIntentId" ELSE NULL END AS capture,
    EXISTS (SELECT 1 FROM public."MemberMoneyLine" reversal WHERE reversal."originalLineId" = l.id) AS reversed
  FROM public."MemberMoneyLine" l
  JOIN public."MemberMoneyJournal" j ON j.id = l."journalId"
  JOIN public."MemberMoneySourceLink" s ON s.id = l."sourceLinkId"
  LEFT JOIN public."PaymentTransaction" p ON s."sourceKind" = 'PAYMENT' AND p.id = s."sourceId"
  LEFT JOIN public."PaymentRefund" r ON s."sourceKind" = 'REFUND' AND r."stripeRefundId" = s."sourceId"
  WHERE booking_id IS NULL OR l."bookingId" = booking_id
), obligations AS (
  SELECT o.id, o."obligationKey" AS key, o.kind, o."faceCents", o."debtorKind", o."memberId", o."organisationId", j.currency
  FROM public."MemberMoneyObligation" o JOIN public."MemberMoneyJournal" j ON j.id = o."journalId"
  WHERE booking_id IS NULL OR EXISTS (SELECT 1 FROM public."MemberMoneyLine" l WHERE l."obligationId" = o.id AND l."bookingId" = booking_id)
), applications AS (
  SELECT a.id, a."sourceLineId", a."obligationId", a."amountCents", a."reversesApplicationId"
  FROM public."MemberMoneyApplication" a JOIN sources s ON s.id = a."sourceLineId"
), reservations AS (
  SELECT r.id, r."attemptKey", r."obligationId", r."stripePaymentIntentId" AS capture, r."amountCents"
  FROM public."MemberMoneyRefundReservation" r JOIN obligations o ON o.id = r."obligationId"
  WHERE NOT EXISTS (SELECT 1 FROM public."MemberMoneyRefundReservationRelease" x WHERE x."reservationId" = r.id)
)
SELECT jsonb_build_object(
  'sources', coalesce((SELECT jsonb_agg(to_jsonb(s)) FROM sources s), '[]'::jsonb),
  'obligations', coalesce((SELECT jsonb_agg(to_jsonb(o)) FROM obligations o), '[]'::jsonb),
  'applications', coalesce((SELECT jsonb_agg(to_jsonb(a)) FROM applications a), '[]'::jsonb),
  'reservations', coalesce((SELECT jsonb_agg(to_jsonb(r)) FROM reservations r), '[]'::jsonb))
$$;

CREATE OR REPLACE FUNCTION member_money_reservation_errors(reservation_id text) RETURNS text[]
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, public AS $$
DECLARE
  r public."MemberMoneyRefundReservation"%ROWTYPE;
  x public."MemberMoneyRefundReservationRelease"%ROWTYPE;
  errors text[] := ARRAY[]::text[];
BEGIN
  SELECT * INTO r FROM public."MemberMoneyRefundReservation" WHERE id = reservation_id;
  IF NOT FOUND THEN RETURN ARRAY['missing_reservation']; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM public."MemberMoneyObligation" o
    JOIN public."MemberMoneyLine" l ON l."obligationId" = o.id
    JOIN public."Payment" p ON p."bookingId" = l."bookingId"
    JOIN public."PaymentTransaction" t ON t."paymentId" = p.id
    WHERE o.id = r."obligationId" AND o.kind = 'REFUND'
      AND t.id = r."paymentTransactionId" AND t."stripePaymentIntentId" = r."stripePaymentIntentId"
  ) AND NOT EXISTS (
    SELECT 1 FROM public."MemberMoneyObligation" o
    JOIN public."MemberMoneyLine" l ON l."obligationId" = o.id
    JOIN public."MemberMoneyLine" receipt ON receipt."bookingId" = l."bookingId"
      AND receipt.account = 'MEMBER_RECEIVABLE' AND receipt.side = 'CREDIT'
    JOIN public."MemberMoneySourceLink" s ON s.id = receipt."sourceLinkId" AND s."sourceKind" = 'PROVIDER_FACT'
    WHERE o.id = r."obligationId" AND o.kind = 'REFUND'
      AND s."sourceId" = r."paymentTransactionId" AND receipt.evidence->>'stripePaymentIntentId' = r."stripePaymentIntentId"
  ) THEN errors := array_append(errors, 'reservation_capture_mismatch'); END IF;
  IF (SELECT coalesce(sum(a."amountCents"::bigint), 0)
    FROM public."MemberMoneyApplication" a
    JOIN public."MemberMoneyLine" l ON l.id = a."sourceLineId"
    JOIN public."MemberMoneySourceLink" s ON s.id = l."sourceLinkId"
    WHERE a."journalId" = r."fundingJournalId" AND a."obligationId" = r."obligationId"
      AND a."reversesApplicationId" IS NULL AND l.account = 'MEMBER_RECEIVABLE' AND l.side = 'CREDIT'
      AND s."sourceId" = r."paymentTransactionId"
      AND (s."sourceKind" = 'PAYMENT'
        OR (s."sourceKind" = 'PROVIDER_FACT' AND l.evidence->>'stripePaymentIntentId' = r."stripePaymentIntentId"))) <> r."amountCents" THEN
    errors := array_append(errors, 'reservation_funding_mismatch');
  END IF;
  SELECT * INTO x FROM public."MemberMoneyRefundReservationRelease" WHERE "reservationId" = r.id;
  IF FOUND THEN
    IF x.reason = 'ANSWERED' THEN
      IF NOT EXISTS (SELECT 1 FROM public."MemberMoneyApplication" a
        JOIN public."MemberMoneyLine" l ON l.id = a."sourceLineId"
        JOIN public."MemberMoneyObligation" o ON o.id = a."obligationId"
        JOIN public."MemberMoneyObligation" root ON root.id = r."obligationId"
        JOIN public."MemberMoneySourceLink" s ON s.id = l."sourceLinkId"
        LEFT JOIN public."PaymentRefund" refund ON refund."stripeRefundId" = x."stripeRefundId"
        WHERE a.id = x."applicationId" AND a."amountCents" = r."amountCents" AND a."reversesApplicationId" IS NULL
          AND l.account = 'REFUND_PAYABLE' AND l.side = 'DEBIT' AND l."obligationId" = o.id
          AND split_part(o."obligationKey", '|for|', 1) = split_part(root."obligationKey", '|for|', 1)
          AND s."sourceKind" = 'REFUND' AND s."sourceId" = x."stripeRefundId"
          AND CASE WHEN refund.id IS NULL THEN l.evidence->>'paymentIntentId'
            ELSE refund."stripePaymentIntentId" END = r."stripePaymentIntentId") THEN
        errors := array_append(errors, 'reservation_answer_mismatch');
      END IF;
    ELSIF NOT EXISTS (SELECT 1 FROM public."MemberMoneyJournal" j WHERE j."reversesJournalId" = r."fundingJournalId") THEN
      errors := array_append(errors, 'reservation_release_without_funding_reversal');
    END IF;
  ELSIF EXISTS (SELECT 1 FROM public."MemberMoneyJournal" j WHERE j."reversesJournalId" = r."fundingJournalId") THEN
    errors := array_append(errors, 'open_reservation_without_funding');
  END IF;
  RETURN errors;
END
$$;

COMMIT;
