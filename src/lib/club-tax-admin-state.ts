import "server-only";

import { BookingStatus } from "@prisma/client";

import { clubTaxPeriodIsRecorded, clubTaxPeriodOn, loadClubTaxSchedule, type ClubTaxPeriod } from "@/lib/club-tax-settings";
import { earliestClubTaxChangeDate } from "@/lib/club-tax-settings-write";
import { addCalendarDays, dateOnlyInstantOf, type CalendarDate } from "@/lib/club-time";
import { loadEffectiveModuleFlagsStrict } from "@/lib/module-settings";
import { prisma } from "@/lib/prisma";
import type { XeroTaxRateOption } from "@/lib/xero-tax-rate-options";
import { readXeroTaxRatesOrNull } from "@/lib/xero-tax-rates";

/**
 * What the GST page's schedule (#4632, ALP-757) shows, served by `GET
 * /api/admin/club-tax` to any admin with `finance:view`. Every read here runs
 * outside any transaction (`INV-LOCK-004`), and nothing in it names a member:
 * the schedule, whether Xero is on, Xero's revenue tax rates, and counts.
 */
export interface ClubTaxAdminPeriod extends ClubTaxPeriod {
  /** "past" ended, "current" is in force today, "scheduled" starts after today. */
  status: "past" | "current" | "scheduled";
  /** False only for the code baseline an absent `"default"` row stands for (`clubTaxPeriodIsRecorded`). */
  recorded: boolean;
}

export interface ClubTaxAdminState {
  periods: ClubTaxAdminPeriod[];
  /** The first date a treatment change covering today or later may start on: tomorrow, in club time. */
  earliestChangeDate: CalendarDate;
  /** Whether the Xero module is on: only then does a period's Xero code get chosen and checked. */
  xeroIntegration: boolean;
  /** Xero's active revenue tax rates, for the code picker; null when Xero is off or could not be read. */
  xeroRevenueRates: XeroTaxRateOption[] | null;
}

export async function readClubTaxAdminState(): Promise<ClubTaxAdminState> {
  const [schedule, earliestChangeDate, flags] = await Promise.all([
    loadClubTaxSchedule(prisma),
    earliestClubTaxChangeDate(),
    loadEffectiveModuleFlagsStrict(),
  ]);
  const xeroIntegration = flags.xeroIntegration;
  const rates = xeroIntegration ? await readXeroTaxRatesOrNull() : null;
  const today = addCalendarDays(earliestChangeDate, -1);
  const current = clubTaxPeriodOn(schedule, today);
  const currentIndex = schedule.indexOf(current);
  return {
    periods: schedule.map((period, index) => ({
      ...period,
      status: index < currentIndex ? "past" : index === currentIndex ? "current" : "scheduled",
      recorded: clubTaxPeriodIsRecorded(period),
    })),
    earliestChangeDate,
    xeroIntegration,
    xeroRevenueRates: rates?.filter((rate) => rate.active && rate.revenue) ?? null,
  };
}

/**
 * How many bookings already made have a night on or after `from`. A change
 * starting then leaves them on the treatment they were made under for their
 * whole life (owner decision A), so their later invoices, edits and credit notes
 * keep the old treatment; the card says so before the change is saved. A draft
 * counts, because it is invoiced under its creation date if it goes ahead.
 */
export async function countBookingsKeepingTreatmentFrom(from: CalendarDate): Promise<number> {
  return prisma.booking.count({
    where: {
      checkOut: { gt: dateOnlyInstantOf(from) },
      status: { notIn: [BookingStatus.CANCELLED, BookingStatus.BUMPED] },
    },
  });
}
