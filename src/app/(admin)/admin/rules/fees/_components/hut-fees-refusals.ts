/**
 * The seasons read needs Bookings view access, so that is the permission a bare
 * 403 on it names. `HutFeesSection` shows this sentence as its notice, or the
 * server's own for a worded 403 (#5347).
 */
export const HUT_FEES_VIEW_FORBIDDEN =
  "You don't have permission to view this section. Hut fees are managed by bookings admins; ask a bookings admin if you need to see nightly rates.";
