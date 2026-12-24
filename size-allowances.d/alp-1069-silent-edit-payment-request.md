# File-size allowance for the silent-edit payment request

file: src/lib/member-guest-consent-service.ts
lines: 1429
reason: a declined or expired guest consent is a booking change nobody chose
  to email about, so it hands its removal result to the shared payment-request
  helper. What it asks for is worked out inside the removal transaction and
  sent after the commit, by the function that already sends this door's other
  after-commit effects; the rule itself lives in silent-edit-payment-request.
  Splitting this file would move the consent state machine, which this change
  is not about.
