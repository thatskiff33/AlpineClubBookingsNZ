import { vi } from "vitest";

type CancelPreviewModule = typeof import("@/lib/cancel-card-refund-shortfall-preview");

/**
 * ALP-1048: the cancel preview's card plan (`readCancelPreviewCardPlan`) for a route suite whose payments have no open
 * card refund row and no card plan to split. It answers with the superseded-capture hold-back the suite already serves
 * (`readSupersededCaptureHeldBack`, the suite's own double) and nothing owed beside it, on an empty ledger, without the
 * read-only snapshot a prisma double does not serve. Its refunded figure is zero, so the route's larger-of read
 * keeps the payment the suite served. The real read is proven in
 * `cancel-card-refund-shortfall-preview.test.ts`, the route's `card-refund-shortfall.test.ts` and, against PostgreSQL,
 * `door-card-refund-attribution-more.realdb.test.ts`.
 *
 *   vi.mock("@/lib/cancel-card-refund-shortfall-preview", async (importOriginal) =>
 *     (await import("@/lib/__tests__/support/cancel-preview-card-plan-double")).supersededOnlyCancelPreviewCardPlan(await importOriginal()));
 */
export function supersededOnlyCancelPreviewCardPlan(original: CancelPreviewModule): CancelPreviewModule {
  return {
    ...original,
    readCancelPreviewCardPlan: vi.fn<CancelPreviewModule["readCancelPreviewCardPlan"]>(async (client, paymentId) => {
      const { readSupersededCaptureHeldBack } = await import("@/lib/superseded-capture-hold-back");
      const { cardPlanHeldBack } = await import("@/lib/card-plan-held-back");
      const superseded = await readSupersededCaptureHeldBack(client as never, paymentId);
      return { ledger: [], heldBack: cardPlanHeldBack({ superseded, payment: null, charges: [] }), refundedAmountCents: 0 };
    }),
  };
}
