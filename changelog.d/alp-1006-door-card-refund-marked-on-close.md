- **A cancellation's or a booking edit's card refund is no longer counted as
  another appeal's.** When an officer approved a refund appeal while the
  cancellation's or edit's own card refund was still waiting on Stripe, and
  the two were for the same amount, the cancellation's or edit's refund could
  later be read as the appeal's. The appeal then showed as paid while its own
  refund was not, and the refund limit on the next appeal read too high, so a
  further appeal could be approved that the club could not pay (Stripe would
  have refused the extra, so no money went out twice). Each refund is now
  marked on its own record when it is made. A booking edit whose card refund
  fails at Stripe also now records why on its refund record, as cancellations
  and appeals already did. Nothing to do after upgrading.
