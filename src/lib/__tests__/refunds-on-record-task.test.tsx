// @vitest-environment jsdom
/**
 * ALP-1230 (`INV-PAY-196`): where a refund on hold is shown to an officer
 * outside its own card. A refund task that carries the check lists the refunds
 * the app has on record; the panel after a cancel for a member speaks of the
 * member; and a held refund's task is never called an appeal.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({ ...((await importOriginal()) as object), useAdminAreaEditAccess: () => true }));

import { ManualRefundTaskQueue } from "@/components/admin/manual-refund-task-queue";
import { CancelBookingSuccessPanel } from "@/components/cancel-booking-success-panel";
import { refundRequestHandBackReason } from "@/lib/manual-refund-task-copy";
import { SECOND_REFUND_QUESTION } from "@/lib/refunds-on-record-words";
import { waitForManualRefundQueueLoaded } from "@/lib/__tests__/support/manual-refund-task-queue-loaded";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";

const TASK = { id: "task-1", bookingId: "booking-1", amountCents: 20_000, reason: "Cancelled. CHECK FIRST: a note", createdAt: "2026-06-01T00:00:00Z", memberName: "Ada Lovelace", checkIn: "2026-07-10T00:00:00Z", checkOut: "2026-07-12T00:00:00Z" };
const onRecord = [{ cents: 20_000, at: "2026-05-20T00:00:00.000Z", how: "by-hand", creditNoteNumber: null }];

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it.each([[onRecord, true], [null, false]])("MUTATION: the refund list shows the refunds on record only beside a task that carries the check", async (refundsOnRecord, shown) => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({ tasks: [{ ...TASK, refundsOnRecord }], autoRefunded: [], dismissed: [] })));
  render(<ManualRefundTaskQueue />);
  await waitForManualRefundQueueLoaded();
  expect(screen.queryByText("$200.00 by bank transfer or in cash, marked paid 20 May 2026") !== null).toBe(shown);
  expect(screen.queryByText(SECOND_REFUND_QUESTION) !== null).toBe(shown);
});

it.each([["member", "the member"], ["organisation", "the organisation"], [null, "you"]] as const)("MUTATION: after a cancel for %s, says whose refund is on hold", (onBehalfOf, to) => {
  render(<CancelBookingSuccessPanel headingRef={{ current: null }} idPrefix="cancel" result={{ refundAmountCents: 0, refundMethod: "credit", heldForCheckCents: 20_000 } as never} onBehalfOf={onBehalfOf} notifiedMember={null} noEmailsSuppressesChoice={false} format={CLUB_FORMAT_TEST} />);
  expect(screen.getByText(`$200.00 is on hold while the club checks whether it has already been refunded to ${to}. The club will let ${to} know.`)).toBeInTheDocument();
});

it("MUTATION: a held refund's task never says it was an appeal", () => {
  expect(refundRequestHandBackReason({ bookingId: "b1", payee: "member", held: true })).toMatch(/^Refund on hold approved on booking b1/);
  expect(refundRequestHandBackReason({ bookingId: "b1", payee: "member" })).toMatch(/^Refund appeal approved on booking b1/);
});
