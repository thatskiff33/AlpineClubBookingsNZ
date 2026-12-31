/** The club's own way of writing money and a date, for the words of a held card refund (`HoldWords`). Read before any transaction opens. */
import type { HoldWords } from "@/lib/card-refund-hold-refunds";
import { getClubFormat } from "@/lib/club-format-settings";
import { bindClubTime } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { formatCents } from "@/lib/utils";

export async function readHoldWords(): Promise<HoldWords> {
  const [format, zone] = await Promise.all([getClubFormat(), readClubTimeZoneOutsideRequest()]);
  const time = bindClubTime(zone, format);
  return { money: (cents) => formatCents(cents, format), date: (at) => time.instantDate(at) };
}
