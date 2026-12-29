- **A finished credit deduction names the right approving officer after a member
  merge (ALP-1236).** If the approving officer's duplicate record was merged
  away while the app was still correcting the credit note in Xero, the audit
  entry named the deleted record, so it was missing from the officer's history.
  It now names the record that stays. Also, when a deduction is cancelled after
  its member was merged, the server log now gives the merge as the reason a
  member-money entry was skipped. No one's credit changes. Nothing to do after
  upgrading.
