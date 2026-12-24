import { readLoadedList } from "@/hooks/loaded-reply";
import { refusalMessageOr } from "@/lib/api-error-message";

/**
 * A check for existing contacts that got no answer (#5347). The officer decides
 * "create new" from it, so a refused, failed or dropped check says it was not
 * completed and what creating one now could do, and never reads as "nobody
 * found". Shared by the booking request contact picker (its route needs Bookings
 * view) and the non-member owner form (its route needs Bookings edit).
 */
const CONTACT_CHECK_FAILED = "The check for existing contacts could not be completed.";
/** The picker's own check on opening, named so it does not read as the officer's typed search. */
export const REQUEST_CONTACT_CHECK_FAILED =
  "The automatic check for contacts that match this request could not be completed.";
const DUPLICATE_WARNING =
  "A matching contact may already exist, so creating a new one could make a duplicate.";

const contactCheckForbidden = (access: string) =>
  `Your admin role cannot check for existing contacts. ${access} access is required. Refresh the page to see the latest permissions.`;
export const REQUEST_CONTACTS_FORBIDDEN = contactCheckForbidden("Bookings view");
export const NON_MEMBER_CONTACTS_FORBIDDEN = contactCheckForbidden("Bookings edit");

/** The contacts a check found, or why it was not completed. */
export type ContactCheck<TContact> = { contacts: TContact[]; refusal: string | null };

/** Runs one check. `contacts` is empty beside a refusal, never "nobody found". */
export async function checkContacts<TContact>(
  url: string,
  forbidden: string,
  failed = CONTACT_CHECK_FAILED,
): Promise<ContactCheck<TContact>> {
  try {
    const response = await fetch(url);
    const contacts = await readLoadedList<TContact>(response, "contacts", failed, forbidden);
    return { contacts, refusal: null };
  } catch (err) {
    return { contacts: [], refusal: refusalMessageOr(err, failed) };
  }
}

export function ContactCheckRefusal({ refusal }: { refusal: string | null }) {
  if (!refusal) return null;
  return (
    <div role="alert" className="space-y-1 text-xs text-danger-11">
      <p>{refusal}</p>
      <p>{DUPLICATE_WARNING}</p>
    </div>
  );
}
