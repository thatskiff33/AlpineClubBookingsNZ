import { writeOutcomeSentence } from "@/hooks/refused-write";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

/**
 * How the stay's dietary/allergy card words a refused or unconfirmed save
 * (#5347). Nothing here quotes the information: a message, a toast or a log
 * must never carry what an officer typed (`INV-PRIV-022`).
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
export const DIETARY_SAVE_FAILED = "Could not save the dietary/allergy information.";

const OUTCOME = "the dietary/allergy information was saved";
const CHECK = "Reload the page to see what is stored for this stay before trying again.";

export const DIETARY_SAVE_UNCONFIRMED = unconfirmedServerWriteMessage(OUTCOME, CHECK);

/** A dropped connection, or a success reply the page could not finish handling. */
export const DIETARY_SAVE_UNVERIFIED = unverifiedWriteMessage(OUTCOME, CHECK);

export function dietarySaveRefusalSentence(status: number, body: unknown): string {
  return writeOutcomeSentence(status, body, {
    failed: DIETARY_SAVE_FAILED,
    unconfirmed: DIETARY_SAVE_UNCONFIRMED,
  });
}
