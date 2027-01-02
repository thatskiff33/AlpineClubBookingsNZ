// @vitest-environment jsdom

import { act, renderHook } from "@testing-library/react";
import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useApprovalNightsQuestion } from "@/components/admin/booking-requests/approval-nights-question";
import { PublicBookingRequestsPanel } from "@/components/admin/booking-requests/public-booking-requests-panel";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => ({ get: () => null }),
}));
vi.mock("next/link", () => ({ default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn() } }));
vi.mock("@/components/ui/select", () => {
  const Plain = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return { Select: Plain, SelectContent: Plain, SelectItem: Plain, SelectTrigger: Plain, SelectValue: () => <span /> };
});
vi.mock("@/components/admin/booking-requests/booking-request-contact-picker", () => ({
  BookingRequestContactPicker: ({ onChange }: { onChange: (choice: object) => void }) => (
    <button type="button" onClick={() => onChange({ mode: "map", memberId: "contact-2" })}>Use another contact</button>
  ),
}));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
  ClubIdentityProvider: ({ children }: { children: ReactNode }) => children,
}));

/** `INV-HOST-061`: the officer's approve button, and the question it is answered with. */
const baseRequest = {
  id: "req-1", type: "GENERAL", status: "PRICED", schoolName: null, lodgeId: "lodge-a", lodgeName: null, otherLodgeId: null, otherLodgeName: null,
  suggestedGuestNightRates: {}, cateringPreference: null, teachers: [], linkedGuestMembers: [], pendingAdultCount: 0, exclusivityRequested: false, requestedByMemberId: null,
  contactFirstName: "Ada", contactLastName: "Reid", contactEmail: "ada@example.com", contactPhone: null, checkIn: "2026-08-01", checkOut: "2026-08-03",
  guests: [{ firstName: "Mia", lastName: "Reid", ageTier: "CHILD" }], message: null, indicativePriceCents: null, priceCents: 12000,
  verifiedAt: "2026-07-01T00:00:00.000Z", pricedAt: null, pricedByMemberId: null, pricedByMemberName: null, reviewedAt: null, reviewedByMemberId: null, reviewedByMemberName: null,
  declineReason: null, convertedBookingId: null, attendeesConfirmedAt: null, convertedMemberId: null, heldBookingId: null, heldBookingStatus: null, version: 3,
  acceptedQuoteOptionId: null, acceptedPriceCents: null, acceptedAt: null, responseMessage: null, responseMessageAt: null, latestQuote: null, createdAt: "2026-07-01T00:00:00.000Z",
};
const children = (...nights: string[]) => [{ name: "Mia Reid", nights }];
const asked = (error: string, ...nights: string[]) => ({ status: 409, body: { error, code: "ADULT_SUPERVISION_CONFIRM_REQUIRED", adultSupervision: { nights, children: children(...nights) } } });
const APPROVED = { status: 200, body: { success: true, type: "GENERAL", bookingId: "b", memberId: "m", priceCents: 12000, paymentLinkExpiresAt: "2026-07-08" } };

let sent: unknown[];
let replies: Array<{ status: number; body: object }>;
let row: typeof baseRequest;
beforeEach(() => {
  sent = [];
  row = baseRequest;
  global.fetch = vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
    if (init?.method === "POST" && url.endsWith("/approve")) {
      sent.push(init.body ? JSON.parse(init.body) : undefined);
      const { status, body } = replies.shift()!;
      return { ok: status < 400, status, json: async () => body };
    }
    return { ok: true, status: 200, json: async () => ({ data: [row] }) };
  }) as unknown as typeof fetch;
});

const QUESTION = /A child is staying with no adult who has agreed to come/;
const approveButton = () => screen.getByRole<HTMLButtonElement>("button", { name: /Approve & send payment link|Record the reason and approve/ });
async function askOnce() {
  render(<PublicBookingRequestsPanel />);
  fireEvent.click(await screen.findByRole("button", { name: "Approve & send payment link" }));
  await screen.findByText(QUESTION);
}
const giveReason = (reason: string) => fireEvent.change(screen.getByLabelText("Reason"), { target: { value: reason } });

describe.each(["PRICED", "ACCEPTED"])("approving a %s public request with a child's night and no adult", (status) => {
  beforeEach(() => { row = { ...baseRequest, status }; });

  it("asks for a reason, then sends it with the nights that were shown", async () => {
    replies = [asked("Give a reason.", "2026-08-01", "2026-08-02"), APPROVED];
    await askOnce();
    expect(sent).toEqual([undefined]);
    // The button is off until there is a reason, so the question takes the focus.
    // It moves in an effect, which can run just after the text appears.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("group", { name: "Nights with no adult" })));
    expect(screen.getByText(/Mia Reid/, { selector: "li, li *" }).closest("li")!.textContent).toMatch(/1 Aug 2026.*2 Aug 2026/);
    // The question says it all; no second message in red beside it.
    expect(screen.queryByText("Give a reason.")).toBeNull();
    expect(approveButton().textContent).toBe("Record the reason and approve");
    expect(approveButton().disabled).toBe(true);
    giveReason("   ");
    expect(approveButton().disabled).toBe(true);
    giveReason(" Aunt is next door. ");
    fireEvent.click(approveButton());
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]).toEqual({ adultSupervisionReason: "Aunt is next door.", adultSupervisionShown: children("2026-08-01", "2026-08-02") });
  });
});

it("says the nights changed when it is asked again, shows the new ones and keeps the reason", async () => {
  replies = [asked("Give a reason.", "2026-08-01"), asked("The nights have changed.", "2026-08-02"), APPROVED];
  await askOnce();
  giveReason("Aunt is next door.");
  fireEvent.click(approveButton());
  expect(await screen.findByText("The nights have changed.")).toBeTruthy();
  expect(screen.getByLabelText<HTMLTextAreaElement>("Reason").value).toBe("Aunt is next door.");
  await waitFor(() => expect(approveButton().disabled).toBe(false));
  fireEvent.click(approveButton());
  await waitFor(() => expect(sent).toHaveLength(3));
  expect(sent[2]).toMatchObject({ adultSupervisionShown: children("2026-08-02") });
});

it("drops the question, and its reason, once another contact is chosen", async () => {
  replies = [asked("Give a reason.", "2026-08-01"), APPROVED];
  await askOnce();
  giveReason("Aunt is next door.");
  fireEvent.click(screen.getByRole("button", { name: "Use another contact" }));
  expect(screen.queryByText(QUESTION)).toBeNull();
  fireEvent.click(approveButton());
  await waitFor(() => expect(sent).toHaveLength(2));
  expect(sent[1]).toEqual({ ownerContactMemberId: "contact-2" });
});

it("keeps one request's reason while another is asked about", () => {
  const { result } = renderHook(() => useApprovalNightsQuestion(() => undefined));
  const [first, second] = [{ id: "req-1", version: 3 }, { id: "req-2", version: 1 }];
  const { status, body } = asked("Give a reason.", "2026-08-01");
  act(() => { result.current.ask(first, status, body); });
  act(() => result.current.setReason(first, "Aunt is next door."));
  act(() => { result.current.ask(second, status, body); });
  expect(result.current.answerFor(first)).toMatchObject({ adultSupervisionReason: "Aunt is next door." });
  expect(result.current.needsReason(second)).toBe(true);
});

it("drops the question, and its reason, once the request itself has changed", () => {
  const { result } = renderHook(() => useApprovalNightsQuestion(() => undefined));
  const asItWas = { id: "req-1", version: 3 };
  const { status, body } = asked("Give a reason.", "2026-08-01");
  act(() => { expect(result.current.ask(asItWas, status, body)).toBe("first"); });
  act(() => result.current.setReason(asItWas, "Aunt is next door."));
  expect(result.current.answerFor(asItWas)).toMatchObject({ adultSupervisionReason: "Aunt is next door." });
  for (const changed of [{ ...asItWas, version: 4 }, { ...asItWas, id: "req-2" }]) {
    expect(result.current.questionFor(changed)).toBeNull();
    expect(result.current.answerFor(changed)).toEqual({});
    expect(result.current.needsReason(changed)).toBe(false);
  }
});
