/**
 * #5470 (PR #5649 review): the one rule for whether an officer's "do not
 * notify" governs a confirm-pending-guests charge, read before the charge (the
 * stamp) and at the route's own settle (whether it asks for the confirmation).
 * The route's tests cover it through the route; these pin the rule itself,
 * including the failed-pre-record exception, which reads the replay's
 * `paymentIntentId` and so must not compile without it.
 */
import { describe, expect, it, vi } from "vitest";

// The owed module's store imports the client; the rule itself reads no database.
vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { officerWithholdsConfirmation, type OfficerChoiceAttempt } from "@/lib/paid-booking-confirmation-owed";

const fresh: OfficerChoiceAttempt = { kind: "fresh", attemptRowId: "txn_fresh", staleIntentIdsToCancel: ["pi_earlier"] };
const replayNoIntent: OfficerChoiceAttempt = { kind: "replay", attemptRowId: "txn_timeout", staleIntentIdsToCancel: [], paymentIntentId: null };
const replayWithIntent: OfficerChoiceAttempt = { kind: "replay", attemptRowId: "txn_member", staleIntentIdsToCancel: [], paymentIntentId: "pi_member" };

// Type-level guard: a replay without its `paymentIntentId` would read as
// `undefined`, never `null`, and silently switch the exception off.
// @ts-expect-error a replay must carry paymentIntentId
const replayMissingIntent: OfficerChoiceAttempt = { kind: "replay", attemptRowId: "txn_x", staleIntentIdsToCancel: [] };
void replayMissingIntent;

describe("officerWithholdsConfirmation (#5470)", () => {
  it("before the charge, stamps only a fresh attempt with \"do not notify\"", () => {
    expect(officerWithholdsConfirmation(fresh, false)).toBe(true);
    expect(officerWithholdsConfirmation(fresh, true)).toBe(false);
    expect(officerWithholdsConfirmation(replayNoIntent, false)).toBe(false);
    expect(officerWithholdsConfirmation(replayWithIntent, false)).toBe(false);
  });

  it("at the settle, governs a fresh attempt's own intent but not an adopted earlier intent", () => {
    expect(officerWithholdsConfirmation(fresh, false, { paymentIntentId: "pi_fresh", preRecorded: true })).toBe(true);
    expect(officerWithholdsConfirmation(fresh, false, { paymentIntentId: "pi_earlier", preRecorded: true })).toBe(false);
    expect(officerWithholdsConfirmation(fresh, false, { paymentIntentId: "pi_earlier", preRecorded: false })).toBe(false);
  });

  it("on a replay, falls back to the officer's choice only when the attempt had no intent and the pre-record failed", () => {
    expect(officerWithholdsConfirmation(replayNoIntent, false, { paymentIntentId: "pi_1", preRecorded: false })).toBe(true);
    expect(officerWithholdsConfirmation(replayNoIntent, false, { paymentIntentId: "pi_1", preRecorded: true })).toBe(false);
    expect(officerWithholdsConfirmation(replayWithIntent, false, { paymentIntentId: "pi_member", preRecorded: false })).toBe(false);
    expect(officerWithholdsConfirmation(replayNoIntent, true, { paymentIntentId: "pi_1", preRecorded: false })).toBe(false);
  });
});
