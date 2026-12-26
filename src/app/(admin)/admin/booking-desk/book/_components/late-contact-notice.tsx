import { Alert } from "@/components/ui/alert";
import type { NonMemberOwner } from "@/components/admin/non-member-contact-form";

/**
 * Tells the officer a contact they had left behind was made after all, and that
 * the booking on the page is still the one they moved on to. The status region
 * stays mounted so that what appears in it is announced.
 */
export function LateContactNotice({ contact }: { contact: NonMemberOwner | null }) {
  return (
    <div role="status">
      {contact && (
        <Alert role="none" className="mb-6" title={`${contact.firstName} ${contact.lastName} was saved as a non-member contact`}>
          <p>
            That finished after you left the form, so this page did not move to a booking for them. To book for them,
            start a Non-member booking, type their name and press Use existing.
          </p>
        </Alert>
      )}
    </div>
  );
}
