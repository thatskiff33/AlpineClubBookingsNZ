// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GroupJoinPageClient } from "@/app/(website-dynamic)/join/[code]/group-join-page-client";

vi.mock("@/lib/use-age-tier-options", () => ({
  useAgeTierOptions: () => [{ tier: "ADULT", label: "Adult" }, { tier: "CHILD", label: "Child" }],
}));

/** `INV-HOST-060`: someone with no login signs up a child with no adult. */
const club = { name: "Alpine Club", lodgeName: "The Lodge" } as unknown as Parameters<typeof GroupJoinPageClient>[0]["club"];
const NIGHTS = ["2026-09-04", "2026-09-05"];
const summary = {
  code: "ABCD2345", status: "OPEN", paymentMode: "EACH_PAYS_OWN", joinerPaymentMode: "EACH_PAYS_OWN", organiserFirstName: "Olive", lodgeName: "The Lodge",
  checkIn: "2026-09-04T00:00:00.000Z", checkOut: "2026-09-06T00:00:00.000Z", joinDeadline: null, isJoinable: true,
};
const ASKED = { status: 409, body: { error: "No adult.", code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights: NIGHTS } } };
let sent: Array<Record<string, unknown>>;
let replies: Array<{ status: number; body: object }>;

beforeEach(() => {
  sent = [];
  replies = [ASKED, { status: 201, body: { success: true } }];
  vi.stubGlobal("fetch", vi.fn(async (_url: string, init?: { method?: string; body?: string }) => {
    if (init?.method !== "POST") return { ok: true, status: 200, json: async () => summary } as Response;
    sent.push(JSON.parse(init.body!));
    const { status, body } = replies.shift()!;
    return { ok: status < 400, status, json: async () => body } as Response;
  }));
});
afterEach(() => vi.unstubAllGlobals());

async function askedAbout() {
  render(<GroupJoinPageClient club={club} code="ABCD2345" />);
  const fill = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  await screen.findByText(/get a secure link to pay/);
  fill("Your first name", "Tom");
  fill("Your last name", "Reid");
  fill("Email", "tom@example.invalid");
  fill("Guest 1 first name", "Mia");
  fill("Guest 1 last name", "Reid");
  fill("Guest 1 age", "CHILD");
  fireEvent.click(screen.getByRole("button", { name: "Request to join" }));
  await screen.findByText(/No adult is staying with a child on/);
}

describe("signing up a child with no adult", () => {
  it("shows the dates, asks for no reason, promises no payment link, and goes on with the same dates", async () => {
    await askedAbout();
    expect(screen.getByRole("alert").textContent).toMatch(/4 Sept 2026 and .*5 Sept 2026/);
    expect(screen.getByRole("alert").textContent).not.toContain("Mia");
    expect(screen.getByRole("alert").textContent).toContain("The lodge's hosting rules may still prevent you from joining");
    expect(screen.getByRole("alert").textContent).not.toMatch(/will then decide/);
    expect(screen.queryByRole("textbox", { name: /reason|looked after/i })).toBeNull();
    expect(screen.queryByText(/secure link/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));
    expect(await screen.findByText(/check your email/)).toBeDefined();
    expect(sent.map((body) => body.adultSupervisionNights)).toEqual([undefined, NIGHTS]);
  });

  it.each([
    ["a guest changes", () => fireEvent.change(screen.getByLabelText("Guest 1 age"), { target: { value: "ADULT" } })],
    ["a guest is added", () => fireEvent.click(screen.getByRole("button", { name: /Add another guest/ }))],
  ])("drops the dates when %s, so the new party is asked afresh", async (_what, change) => {
    await askedAbout();
    change();
    expect(screen.queryByText(/No adult is staying/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Request to join" }));
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).not.toHaveProperty("adultSupervisionNights");
  });
});
