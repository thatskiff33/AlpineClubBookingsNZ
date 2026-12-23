- **A read-only measurement for credit restores written before 8 Jul 2026
  (#3879).** `pnpm run payments:audit-restore-disposition` reports, on a
  restored backup, how many bookings an old credit restore is still counted
  as account credit on, and what the refund-note self-heal, the refund
  headroom, the refunded-total audit, the capacity-race correction and the
  card-refund overflow alert would answer once that restore is recognised.
  It changes no figure and writes nothing. Nothing to do after upgrading.
