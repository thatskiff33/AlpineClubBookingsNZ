/**
 * What deactivating a lodge does to what it already has, in the words an
 * officer reads (ALP-1211). The Lodges page's confirmation and the server's
 * `LODGE_HAS_DEPENDENCIES` refusal both say this. A leaf: the page imports it.
 */
export const LODGE_DEACTIVATION_EFFECT =
  "Deactivating leaves these in place but stops new bookings and new waitlist offers here. Entries on this lodge's waitlist also stop receiving offers at other lodges. When you reactivate the lodge, they rejoin in their original order.";
