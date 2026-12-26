/**
 * ALP-1126: what the officers are told when a group was marked paid with a
 * payment as it was being refunded. The race that causes it is proved on
 * PostgreSQL in `group-settlement-invoice-binding-races.realdb.test.ts`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ sendOnce: vi.fn(), sendFailure: vi.fn(), audit: vi.fn(), group: vi.fn() }));
vi.mock("@/lib/admin-alert-once-replayable", () => ({ sendReplayableAdminAlertOnceEver: mocks.sendOnce }));
vi.mock("@/lib/email", () => ({ sendAdminPaymentFailureAlert: mocks.sendFailure }));
vi.mock("@/lib/audit", () => ({ logAudit: mocks.audit }));
vi.mock("@/lib/prisma", () => ({ prisma: { groupBooking: { findUnique: mocks.group } } }));

import { alertGroupSettlementFoundRefunded } from "@/lib/group-settlement-refund-alert";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const PAYMENT = { id: "pi_group", amount: 9000, metadata: { groupBookingId: "group-1" } } as never;
const alertFor = (mark: Parameters<typeof alertGroupSettlementFoundRefunded>[1]) =>
  alertGroupSettlementFoundRefunded(PAYMENT, mark, CLUB_FORMAT_TEST);

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.group.mockResolvedValue(null);
});

describe("alertGroupSettlementFoundRefunded", () => {
  it("tells the officers once per payment that the group reads as paid and its $90.00 went back", async () => {
    await alertFor({ outcome: "group_paid", organiserBookingId: "org-booking" });

    expect(mocks.sendOnce).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        key: "group-settlement-paid-but-refunded:pi_group",
        format: CLUB_FORMAT_TEST,
        alert: {
          kind: "payment-recovery",
          bookingId: "org-booking",
          amountCents: 9000,
          paymentIntentId: "pi_group",
          errorMessage: expect.stringMatching(/^This group is marked paid, but its payment pi_group of \$90\.00 was refunded/),
        },
      })
    );
    expect(mocks.sendFailure).not.toHaveBeenCalled();
  });

  it("says a refund this delivery recorded was not counted", async () => {
    await alertFor({ outcome: "recorded" });

    expect(mocks.sendFailure).toHaveBeenCalledTimes(1);
    expect(mocks.sendOnce).not.toHaveBeenCalled();
  });

  it.each([[{ outcome: "unchanged" } as const], [undefined]])("is silent when there was nothing to record: %o", async (mark) => {
    await alertFor(mark);

    expect(mocks.sendFailure).not.toHaveBeenCalled();
    expect(mocks.sendOnce).not.toHaveBeenCalled();
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
