import type { WriteWording } from "@/hooks/refused-write";

/**
 * How the stay's dietary/allergy card words a refused or unconfirmed save
 * (#5347), for `sendWrite`. Nothing here quotes the information: a message, a
 * toast or a log must never carry what an officer typed (`INV-PRIV-022`).
 *
 * The route is `PATCH /api/admin/bookings/[id]/guest-dietary`. It is admin
 * only: `requireAdmin` needs Bookings edit and the dietary grant re-reads it
 * from the database. The card is rendered only for a viewer holding a Bookings
 * view grant, and its Edit button only for one who can edit, so a member never
 * reaches the write. A bare 403 is the shared save reason (the admin role can
 * view but not change); a worded 403 keeps its sentence. The route sends no
 * busy 503. Its write and audit row share one transaction, so a server fault
 * can follow a commit and says so; a 4xx keeps the route's sentence (a guest
 * who changed since the page loaded, the field switched off).
 */
export const DIETARY_SAVE: WriteWording = {
  failed: "Could not save the dietary/allergy information.",
  outcome: "the dietary/allergy information was saved",
  check: "Reload the page to see what is stored for this stay before trying again.",
};
