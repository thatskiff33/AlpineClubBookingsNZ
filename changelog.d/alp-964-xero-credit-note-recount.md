- **Retrying a Xero credit note no longer counts the same refund twice (#5711).**
  If another update makes the club retry just one payment, the retry now
  excludes a credit note already counted on a different payment.
- **Officers no longer miss a payment check email when Xero recalculates a refund twice (#5779).**
  If the club cannot confirm that a bank transfer arrived, a second calculation
  no longer drops the first warning. Replaying the same change sends no repeat.
