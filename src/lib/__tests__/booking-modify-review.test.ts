/** The one decision a change makes about a booking's no-adult review (`INV-HOST-056`). */
import { AdminReviewStatus, BookingStatus } from "@prisma/client";
import { describe, expect, it } from "vitest";

import type { AdultSupervisionMode, UncoveredChild } from "@/lib/adult-supervision";
import { resolveModifyReviewUpdate, supervisionPreview, type ReviewedBooking } from "@/lib/booking-modify-review";
import { BookingModifyReviewJustificationRequiredError } from "@/lib/booking-modify-validation";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const [FRI, SAT, SUN] = ["2026-09-04", "2026-09-05", "2026-09-06"] as const;
const gap = (...nights: string[]): UncoveredChild[] => (nights.length > 0 ? [{ guestId: "mia", name: "Mia", index: 0, nights }] : []);
const decided = (...nights: string[]) => ({ version: 1, uncovered: [], decided: [{ guestId: "mia", nights }] });

const NEVER: ReviewedBooking = {
  status: BookingStatus.PAID, requiresAdminReview: false, adminReviewReason: null, memberReviewJustification: null, adminReviewStatus: null,
  adminReviewNotes: null, adminReviewedById: null, adminReviewedAt: null, adultSupervisionEvidence: null,
};
const recorded = (adminReviewStatus: AdminReviewStatus, evidence: object | null = null): ReviewedBooking => ({
  ...NEVER, requiresAdminReview: true, adminReviewStatus, adminReviewReason: "Old words", memberReviewJustification: "Old reason",
  adultSupervisionEvidence: evidence as never,
});

type Nights = readonly string[];
function decide(booking: ReviewedBooking, before: Nights, after: Nights, over: {
  mode?: AdultSupervisionMode; role?: "ADMIN" | "USER"; reason?: string; heldBefore?: Nights; heldAfter?: Nights; coveredByOtherHalf?: boolean;
  door?: Parameters<typeof resolveModifyReviewUpdate>[0]["door"];
} = {}) {
  const change = {
    mode: over.mode ?? ("ADMIN_REVIEW_REQUIRED" as const), before: gap(...before), after: gap(...after),
    heldBefore: gap(...(over.heldBefore ?? [FRI, SAT])), heldAfter: gap(...(over.heldAfter ?? over.heldBefore ?? [FRI, SAT])),
    coveredByOtherHalf: over.coveredByOtherHalf ?? false,
  };
  return resolveModifyReviewUpdate({
    booking, role: over.role ?? "USER", actorId: "actor", change, memberReviewJustification: over.reason, format: CLUB_FORMAT_TEST, door: over.door,
  });
}

describe("what a change opens", () => {
  it("nothing for a gap that was already there", () => {
    expect(decide(NEVER, [SAT], [SAT])).toMatchObject({ requiresAdminReview: false, adminReviewStatus: null, parkForReview: false });
    expect(decide(NEVER, [SAT, SUN], [SAT])).toMatchObject({ requiresAdminReview: false });
  });

  it("a review for the new night alone, with the member's reason", () => {
    expect(() => decide(NEVER, [SAT], [SAT, SUN])).toThrow(BookingModifyReviewJustificationRequiredError);
    expect(decide(NEVER, [SAT], [SAT, SUN], { reason: " Aunt " })).toMatchObject({
      adminReviewStatus: "PENDING", memberReviewJustification: "Aunt", parkForReview: true,
      adminReviewReason: expect.stringMatching(/6 Sept? 2026/),
      adultSupervisionEvidence: { uncovered: [{ guestId: "mia", nights: [SUN] }], decided: [] },
    });
  });

  it("an approval in the officer's name, for the nights it opens", () => {
    expect(decide(NEVER, [], [SUN], { role: "ADMIN" })).toMatchObject({
      adminReviewStatus: "APPROVED", adminReviewedById: "actor", parkForReview: false,
      adultSupervisionEvidence: { decided: [{ guestId: "mia", nights: [SUN] }] },
    });
  });

  it("nothing while the rule is off", () => {
    expect(decide(NEVER, [], [SUN], { mode: "DISABLED" })).toMatchObject({ requiresAdminReview: false });
  });
});

describe("what an approval covers", () => {
  it("the nights it decided, so taking the adult off another one asks again", () => {
    const approved = recorded("APPROVED", decided(SUN));
    expect(decide(approved, [], [SUN])).toMatchObject({ adminReviewStatus: "APPROVED", adminReviewReason: "Old words" });
    expect(decide(approved, [SUN], [SAT, SUN], { reason: "Why" })).toMatchObject({
      adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ guestId: "mia", nights: [SAT] }], decided: [{ guestId: "mia", nights: [SUN] }] },
    });
  });

  it("with no evidence, every night held before; written down once those nights change", () => {
    const old = recorded("APPROVED");
    expect(decide(old, [], [SAT])).toMatchObject({ adminReviewStatus: "APPROVED", adultSupervisionEvidence: null });
    const pinned = decide(old, [FRI, SAT], [FRI, SAT], { heldAfter: [FRI, SAT, SUN] });
    expect(pinned).toMatchObject({ adminReviewStatus: "APPROVED", adultSupervisionEvidence: { decided: [{ nights: [FRI, SAT] }] } });
    // The night added with an adult was never approved, so losing that adult asks.
    const next = { ...old, adultSupervisionEvidence: pinned.adultSupervisionEvidence as never };
    expect(() => decide(next, [FRI, SAT], [FRI, SAT, SUN], { heldBefore: [FRI, SAT, SUN] })).toThrow(BookingModifyReviewJustificationRequiredError);
  });
});

describe("columns the release before this rule wrote while both ran", () => {
  const evidence = { version: 1, uncovered: [{ guestId: "mia", nights: [SAT] }], decided: [] };

  it("its approval, which leaves the evidence as it was, covers the nights that were open", () => {
    expect(decide(recorded("APPROVED", evidence), [], [SAT])).toMatchObject({ adminReviewStatus: "APPROVED" });
    expect(() => decide(recorded("APPROVED", evidence), [SAT], [SAT, SUN])).toThrow(BookingModifyReviewJustificationRequiredError);
  });

  it("a review it cleared has decided nothing, whatever the evidence says", () => {
    const cleared = { ...NEVER, adultSupervisionEvidence: decided(SAT) as never };
    expect(decide(cleared, [], [SAT], { reason: "Why" })).toMatchObject({ adminReviewStatus: "PENDING", adultSupervisionEvidence: { decided: [] } });
  });
});

it("a review that was marked but never asked for is settled by the next edit, so the booking is not left unpayable", () => {
  const stuck = { ...NEVER, requiresAdminReview: true };
  expect(() => decide(stuck, [SAT], [SAT])).toThrow(BookingModifyReviewJustificationRequiredError);
  expect(decide(stuck, [SAT], [SAT], { reason: "Why" })).toMatchObject({ adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ nights: [SAT] }] } });
  expect(decide(stuck, [SAT], [SAT], { role: "ADMIN" })).toMatchObject({ adminReviewStatus: "APPROVED" });
  expect(decide(stuck, [SAT], [SAT], { mode: "DISABLED" })).toMatchObject({ requiresAdminReview: false });
});

it("a reason sent when no review opens is not stored", () => {
  expect(decide(NEVER, [SAT], [SAT], { reason: "Unasked" })).toMatchObject({ memberReviewJustification: null });
  expect(decide(NEVER, [], [SAT], { reason: "Unasked", mode: "DISABLED" })).toMatchObject({ memberReviewJustification: null });
});

describe("an open review", () => {
  const open = recorded("PENDING", { version: 1, uncovered: [{ guestId: "mia", nights: [SAT, SUN] }], decided: [] });

  it("stays while a gap is left, follows the nights, and is not asked about again", () => {
    expect(decide(open, [SAT, SUN], [SUN])).toMatchObject({
      adminReviewStatus: "PENDING", memberReviewJustification: "Old reason", parkForReview: true,
      adultSupervisionEvidence: { uncovered: [{ guestId: "mia", nights: [SUN] }] },
    });
    // The nights it was about are covered, and an older gap is not: still for the officer.
    expect(decide(open, [FRI, SAT, SUN], [FRI])).toMatchObject({ adminReviewStatus: "PENDING", adultSupervisionEvidence: { uncovered: [{ nights: [FRI] }] } });
    expect(decide(open, [SAT, SUN], [SUN], { mode: "DISABLED" })).toMatchObject({ adminReviewStatus: "PENDING" });
  });

  it("clears once no gap is left, except where only an officer may release it", () => {
    expect(decide(open, [SAT, SUN], [])).toMatchObject({ requiresAdminReview: false, adminReviewStatus: null, adultSupervisionEvidence: null });
    const door = { approvedNote: "", parkedKeepsReview: true };
    expect(decide({ ...open, status: BookingStatus.AWAITING_REVIEW }, [SAT, SUN], [], { door })).toMatchObject({ adminReviewStatus: "PENDING" });
    expect(decide(open, [SAT, SUN], [], { door })).toMatchObject({ adminReviewStatus: null });
  });

  it("from before split halves were one party is left as it was", () => {
    expect(decide(recorded("PENDING"), [], [], { coveredByOtherHalf: true })).toMatchObject({ adminReviewStatus: "PENDING", adultSupervisionEvidence: null });
    expect(decide(recorded("PENDING"), [], [])).toMatchObject({ adminReviewStatus: null });
  });

  it("a declined one stays declined while its cancel finishes", () => {
    expect(decide(recorded("REJECTED"), [], [SUN])).toMatchObject({ adminReviewStatus: "REJECTED", adultSupervisionEvidence: null });
  });
});

it("the preview names the new nights, and asks for a reason only when the save will", () => {
  const change = {
    mode: "ADMIN_REVIEW_REQUIRED" as const, before: gap(SAT), after: gap(SAT, SUN), heldBefore: gap(SAT), heldAfter: gap(SAT, SUN), coveredByOtherHalf: false,
  };
  expect(supervisionPreview(NEVER, change)).toEqual({ needsReason: true, nights: [SUN], children: [{ name: "Mia", nights: [SUN] }] });
  expect(supervisionPreview(recorded("PENDING"), change)).toMatchObject({ needsReason: false, nights: [SUN] });
  expect(supervisionPreview(NEVER, { ...change, mode: "DISABLED" })).toEqual({ needsReason: false, nights: [], children: [] });
});
