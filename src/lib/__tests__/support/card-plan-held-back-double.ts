import { vi } from "vitest";

import type { CardPlanHeldBack } from "@/lib/card-plan-held-back";

type CardPlanHeldBackModule = typeof import("@/lib/card-plan-held-back");

/**
 * ALP-1033: a card plan's hold-back (`readCardPlanHeldBack`, and a hand-back
 * allocation's, `readHandBackAllocationHeldBack`) for a suite whose
 * payments have no open card refund row. It answers with the superseded-capture
 * hold-back the suite already serves (`readSupersededCaptureHeldBack`, the
 * suite's own double or the real read) and nothing owed beside it, without the
 * lock(1) check or the reads of the card refund rows and charges a tx double
 * does not serve. The real read is proven in `card-plan-held-back.test.ts`,
 * `refund-request-hand-back.test.ts` and, against PostgreSQL, in
 * `door-card-refund-attribution-more.realdb.test.ts`.
 *
 *   vi.mock("@/lib/card-plan-held-back", async (importOriginal) =>
 *     (await import("./support/card-plan-held-back-double")).supersededOnlyCardPlanHeldBack(await importOriginal()));
 */
export function supersededOnlyCardPlanHeldBack(original: CardPlanHeldBackModule): CardPlanHeldBackModule {
  const read = async (db: Parameters<CardPlanHeldBackModule["readCardPlanHeldBackAsAdvice"]>[0], paymentId: string, sizedOn?: CardPlanHeldBack["superseded"]) => {
    const { readSupersededCaptureHeldBack } = await import("@/lib/superseded-capture-hold-back");
    return original.cardPlanHeldBack({ superseded: sizedOn ?? await readSupersededCaptureHeldBack(db, paymentId), payment: null, charges: [] });
  };
  return {
    ...original,
    // ALP-1054: the third argument is the options object (`{ superseded, ownSenderKeyPrefix }`), not the bare reading.
    readCardPlanHeldBack: vi.fn<CardPlanHeldBackModule["readCardPlanHeldBack"]>(
      (db, paymentId, sizedOn) => read(db, paymentId, sizedOn?.superseded),
    ),
    readCardPlanHeldBackAsAdvice: vi.fn<CardPlanHeldBackModule["readCardPlanHeldBackAsAdvice"]>(
      (db, paymentId, sizedOn) => read(db, paymentId, sizedOn?.superseded),
    ),
    // ALP-1035: no refund is recorded mid-read, so an edit sizes its cash on the payment its door loaded.
    readRefundedAfterCardPlanHeldBack: vi.fn(async () => null),
    // #5997 review F2: a late capture's own refund in flight (`readUnrowedReservedCentsOnCharge`): none reserved.
    readUnrowedReservedCentsOnCharge: vi.fn(async () => 0),
    // A hand-back's allocation (`readHandBackAllocationHeldBack`): the same answer for either kind of route.
    readHandBackAllocationHeldBack: vi.fn((db: Parameters<CardPlanHeldBackModule["readHandBackAllocationHeldBack"]>[0], paymentId: string) => read(db, paymentId)),
  };
}
