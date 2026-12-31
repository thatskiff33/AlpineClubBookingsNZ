/**
 * The children's rule (`INV-HOST-054`) for a suite whose database double holds no
 * policy rows and no split halves: officer approval, the built-in choice, on this
 * booking alone. The rule itself stays the real one, so a party with a child's
 * night uncovered is still refused, parked or approved as it would be.
 *
 *   vi.mock("@/lib/adult-supervision-party", async (importOriginal) =>
 *     (await import("./support/adult-supervision-double")).builtInSupervision(await importOriginal()));
 */
import { assessAdultSupervision } from "@/lib/adult-supervision";

type PartyModule = typeof import("@/lib/adult-supervision-party");

export function builtInSupervision(original: PartyModule): PartyModule {
  return {
    ...original,
    loadAdultSupervisionMode: async () => "ADMIN_REVIEW_REQUIRED",
    assessPlannedParty: async (_db, _lodgeId, guests, range) =>
      assessAdultSupervision(guests, range, "ADMIN_REVIEW_REQUIRED"),
    loadSupervisionChange: async (_tx, booking, after) =>
      original.supervisionChange("ADMIN_REVIEW_REQUIRED", booking, after, []),
  };
}
