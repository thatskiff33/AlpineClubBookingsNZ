/**
 * What deactivating a lodge does to what it already has, in the words an
 * officer reads (ALP-1211). The Lodges page's confirmation and the server's
 * `LODGE_HAS_DEPENDENCIES` refusal both say this. A leaf: the page imports it.
 */
export const LODGE_DEACTIVATION_EFFECT =
  "Deactivating leaves these in place but stops new bookings and new waitlist offers here. People on this waitlist may still get offers at other open lodges they chose. Otherwise offers pause. When you reactivate this lodge, the queue keeps its original order.";
