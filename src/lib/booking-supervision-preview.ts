import type { Prisma, Role } from "@prisma/client";

import type { AdultMemberHostingPolicyDb } from "@/lib/adult-member-hosting-review";
import { loadSupervisionChange, otherHalfReviewNotice } from "@/lib/adult-supervision-party";
import { supervisionPreview, supervisionReviewRole } from "@/lib/booking-modify-review";
import { clubFormatValues } from "@/lib/club-format-server";

type PreviewedBooking = Parameters<typeof loadSupervisionChange>[1] & Parameters<typeof supervisionPreview>[0];

/**
 * What an edit does to the children's cover, for every branch of the edit preview
 * (`INV-HOST-056`), judged as the save will judge it: the nights it opens on this
 * booking, whether saving asks for a reason, whether it is itself the approval, and
 * what it does to the other half of a split booking.
 */
export async function loadSupervisionPreview(
  db: AdultMemberHostingPolicyDb & Pick<Prisma.TransactionClient, "booking">,
  booking: PreviewedBooking,
  after: Parameters<typeof loadSupervisionChange>[2],
  actor: { id: string; role: Role; takesOff?: ReadonlyArray<{ memberId: string | null }> },
) {
  const change = await loadSupervisionChange(db, booking, after);
  return {
    ...supervisionPreview(booking, change),
    savingApproves: supervisionReviewRole(actor.role, actor.id, actor.takesOff ?? []) === "ADMIN",
    otherHalfNotice: otherHalfReviewNotice(change, await clubFormatValues()),
  };
}
