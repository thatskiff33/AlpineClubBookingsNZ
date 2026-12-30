- **Xero Operations:** If Xero refuses a booking's card payment and another
  step also fails, **Retry** now finishes both on the same invoice. Previously
  it could mark the invoice done while Xero still showed the card amount due.
  If Xero recorded the card payment but its answer was lost, Retry finds that
  payment and does not record it twice.
  A late payment the club kept also stays visible if its refund note check fails.
