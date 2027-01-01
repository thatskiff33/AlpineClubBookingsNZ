- **Five false alarms about group payments are gone (#4521).** After a group was
  paid by card, refunded and paid again, the nightly ledger census called the
  first joiners' correct records wrong, and the ledger back-post and the
  paid-place check misread the group. A joiner's own cancellation whose card
  refund Stripe failed later read as short by the refund. And once an organiser
  had paid an extra for one joiner, such as $10.00 for a dearer night, the census
  reported that joiner and the back-post refused the whole group. A joiner whose
  place was free was also refused when the group's card payment was unpaid, or
  came too late and was given back. No stored amount was wrong, and none has
  changed.
