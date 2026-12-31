-- ALP-1242 (#5535): a marker, not a schema change. When this migration finished on
-- an install is the cutoff for holding a card refund on a Stripe refund nobody can
-- explain (`CARD_REFUND_UNEXPLAINED_HOLD_CUTOFF_MIGRATION` in
-- src/lib/card-refund-unexplained-cutoff.ts): one made by hand before it holds nothing
-- (owner decision, 28 Dec 2026).
-- Readable by the previous release: it changes nothing it reads.
SELECT 1;
