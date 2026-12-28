- **Joining a family and confirming subscription billing no longer fail when the
  same row is being deleted at that moment (ALP-1253).** If an officer removed a
  member from a family at the instant that member accepted an invitation, the
  accept could fail and save nothing. The same could happen when a partner
  claimed their invite, when an officer linked a dependent, and when an officer
  approved a family request. The two now take turns: whichever is saved last
  decides whether the member is in the family.

  Linking, pushing or unlinking a member's Xero contact clears their unbilled
  subscription rows. Doing that during a subscription billing run could fail the
  whole run, or fail the Xero change. The Xero change now waits for the run, up
  to about a minute and a half, and a row the run has billed is kept. Nothing
  was billed twice or lost before this fix. Nothing to do after upgrading.
