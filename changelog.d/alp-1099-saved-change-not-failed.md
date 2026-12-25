- **A booking change that was saved no longer answers "failed" because an email
  could not be prepared.** After saving, the site emails the member guests and
  family members it added or took off. If one of those emails could not be
  prepared, the person was told the change had failed, and might make it again.
  The same fault could also skip what came after the email: the refund or extra
  card payment, the audit entry and the Xero update. This is fixed for adding or
  removing guests, editing a booking, approving a booking request, a school
  booking or a policy exception, holding a quote's beds, and declining,
  correcting or cancelling a request that held beds. An email that could not be
  prepared is now logged, and the change is reported as saved. Nothing to do
  after upgrading.
