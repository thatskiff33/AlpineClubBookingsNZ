- **A dismissed bank refund to re-confirm can no longer be put back on the queue after its booking was cancelled (ALP-1055).**
  When a voided bank refund note leaves a "bank refund to re-confirm" task, and
  an officer dismissed it before the booking was cancelled, the cancellation
  worked out its own refund without that money. Reopening the dismissed task
  afterwards could promise the member the same money twice, because a refund
  the treasurer still has to pay by hand did not yet count against the payment.
  The reopen is now refused with a message saying so, as it already was for an
  edit refund. A task dismissed after the cancellation still reopens as before,
  and an older one whose dismissal recorded no booking status is refused for a
  person to check. Nothing to do after upgrading.
