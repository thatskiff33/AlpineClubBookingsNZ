"use client";

import type { ReactNode } from "react";
import { useClubFormat } from "@/components/club-format-provider";
import { describeSupervisionNights } from "@/lib/adult-supervision";

/**
 * The dates a child has no adult, for someone joining a group with no login
 * (`INV-HOST-060`). Dates only: the page is public, so it never names a guest.
 */
export function NoAdultDates({ nights, children }: { nights: readonly string[]; children: ReactNode }) {
  const format = useClubFormat();
  return (
    <div role="alert" className="space-y-2 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm text-warning-11">
      <p className="font-medium">No adult is staying with a child on {describeSupervisionNights(nights, format)}.</p>
      <p>{children}</p>
      <p>
        The lodge&apos;s hosting rules may still prevent you from joining. If your request goes
        to a Booking Officer, there is nothing to pay until they approve it.
      </p>
    </div>
  );
}
