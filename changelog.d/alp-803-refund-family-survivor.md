- **Withdrawing a whole refund debt after a member merge now settles it on the surviving member (#5438).**
  When a refund the club owed to a member who was later merged into another member record was withdrawn in full
  (an appeal put back to pending, or a late card capture the treasurer kept), and the refund had already been moved
  to the surviving member, the journal left the merged-away member owing a negative refund and the survivor owing
  the same amount back. Neither balance was real.

  The withdrawal now closes the debt on the surviving member, so both members end at nothing owed. This is a
  journal correction only: no member is paid or charged a different amount. The refund-reservations report lists
  any booking left unbalanced this way before the upgrade, as `REFUND_PAYABLE_UNBALANCED`, and the owner can
  repair those bookings with `pnpm run member-money:refund-reservations --repair-refund-families`. The owner's
  steps are in the after-deploy notes.
