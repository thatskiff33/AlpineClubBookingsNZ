- **Joining a family and confirming subscription billing no longer fail when the
  same row is being deleted at that moment (ALP-1253).** If an officer removed a
  member from a family at the instant that member accepted an invitation, the
  accept could fail and save nothing. The same could happen when a partner
  claimed their invite, when an officer linked a dependent, and when an officer
  approved a family request. The two changes now take turns. If the removal
  comes first, the member is added back. If the member was still in the family
  when they joined, the removal takes them out. Editing or deleting a family also
  waits its turn when somebody is joining it, or when another officer is editing
  or deleting the same family. Cancelling, deactivating, deleting or archiving
  the member a family is billed to waits its turn as well. Billing a family to a
  member who is being removed at that moment waits, and then says that person
  cannot be billed. Deleting or renaming a family that is already gone now says it
  was not found, instead of failing. A family or fee save that waits too long says
  nothing was saved and to try again. A child linked to a member and added
  to their family just as their cancellation is approved is now listed with the
  others it leaves without a parent.

  Linking, pushing or unlinking a member's Xero contact clears their unbilled
  subscription rows. Doing that while subscription billing was charging one of
  those rows could fail the whole billing run, or fail the Xero change. The Xero
  change now waits for a run billing one of those years, up to about a minute
  and a half, and a row the run has billed is kept. A row an officer marks as paid
  by hand at that moment is kept too; before, the mark and the row were lost
  (ALP-1264). The old fault never billed anyone twice. Nothing to do after upgrading.
