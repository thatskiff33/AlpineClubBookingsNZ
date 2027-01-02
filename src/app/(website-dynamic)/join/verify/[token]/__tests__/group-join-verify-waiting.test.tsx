// @vitest-environment jsdom

import { fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GroupJoinVerifyPageClient } from "@/app/(website-dynamic)/join/verify/[token]/group-join-verify-page-client";

/** `INV-HOST-060`: what a sign-up with no login is told before and after confirming. */
const club = { name: "Alpine Club", lodgeName: "The Lodge" } as unknown as Parameters<typeof GroupJoinVerifyPageClient>[0]["club"];
const page = (body: object, noAdultNights?: string[]) => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), { status: 200 })));
  render(<GroupJoinVerifyPageClient club={club} token={"a".repeat(64)} noAdultNights={noAdultNights} />);
};
afterEach(() => vi.unstubAllGlobals());

describe("confirming a sign-up", () => {
  it("shows the dates with no adult and promises no payment, then says it waits", async () => {
    page({ outcome: "waiting", bookingId: "b" }, ["2026-09-05"]);
    expect(screen.getByText(/No adult is staying with a child on .*5 Sept 2026/)).toBeDefined();
    expect(screen.queryByText(/secure page to pay/)).toBeNull();
    expect(screen.getByRole("alert").textContent).toMatch(/hosting rules may still prevent you from joining/);
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByText(/waiting for a Booking Officer/)).toBeDefined();
    expect(screen.getByText(/There is nothing to pay yet/)).toBeDefined();
    expect(screen.queryByText(/payment link/)).toBeNull();
  });

  it("goes to payment as before when every night has an adult", () => {
    page({});
    expect(screen.getByRole("button", { name: "Confirm and continue to payment" })).toBeDefined();
    expect(screen.queryByText(/No adult is staying/)).toBeNull();
  });

  it.each([
    ["waiting", /waiting for a Booking Officer/],
    ["payable", /Check your email for the payment link/],
    ["paid", /nothing more to pay/],
    ["ended", /no longer going ahead/],
    [undefined, /Check your email for the payment link/],
  ])("opened again, says where it stands: %s", async (standing, says) => {
    page({ outcome: "already_done", bookingId: "b", standing });
    fireEvent.click(screen.getByRole("button", { name: /Confirm/ }));
    expect(await screen.findByText(says)).toBeDefined();
    if (standing !== "payable" && standing !== undefined) expect(screen.queryByText(/payment link/)).toBeNull();
    // It replaced the button just pressed.
    expect(document.activeElement?.textContent).toMatch(says);
  });

  it("does not claim an unpaid place is confirmed when the approval email never arrived", () => {
    render(<GroupJoinVerifyPageClient club={club} token={"a".repeat(64)} standing="payable" />);
    expect(screen.getByText(/not confirmed until you pay/i)).toBeDefined();
    expect(screen.getByText(/contact Alpine Club/)).toBeDefined();
  });

  it("opened after the link was used, says where it stands at once and promises no payment", () => {
    render(<GroupJoinVerifyPageClient club={club} token={"a".repeat(64)} standing="waiting" />);
    expect(screen.getByText(/waiting for a Booking Officer/)).toBeDefined();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByText(/secure page to pay/)).toBeNull();
    expect(document.activeElement).toBe(document.body);
  });
});
