"use client";

import type { ReactNode } from "react";
import { useClubFormat } from "@/components/club-format-provider";
import { describeSupervisionNights } from "@/lib/adult-supervision";

/**
 * The dates a child has no adult, on a page anybody can open (`INV-HOST-060`,
 * `INV-HOST-061`). Dates only: it never names a guest. Use the `status` role where
 * the dates are information that appears while somebody types.
 */
export function NoAdultDatesBox({
  nights,
  role,
  children,
}: {
  nights: readonly string[];
  role: "alert" | "status";
  children: ReactNode;
}) {
  const format = useClubFormat();
  return (
    <div role={role} className="space-y-2 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm text-warning-11">
      <p className="font-medium">No adult is staying with a child on {describeSupervisionNights(nights, format)}.</p>
      {children}
    </div>
  );
}

/** Those dates, for someone joining a group with no login. */
export function NoAdultDates({ nights, children }: { nights: readonly string[]; children: ReactNode }) {
  return (
    <NoAdultDatesBox nights={nights} role="alert">
      <p>{children}</p>
      <p>
        The lodge&apos;s hosting rules may still prevent you from joining. If your request goes
        to a Booking Officer, there is nothing to pay until they approve it.
      </p>
    </NoAdultDatesBox>
  );
}
