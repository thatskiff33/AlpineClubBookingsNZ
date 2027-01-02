// @vitest-environment jsdom

/**
 * #5347 step 12b: every refused, unanswered or unreadable reply on the booking
 * request panels, site by site.
 */
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render";
import type { ReactElement, ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BookingApprovalsPanel } from "@/components/admin/booking-requests/booking-approvals-panel";
import { BookingRequestCorrectionEditor, type CorrectableBookingRequest } from "@/components/admin/booking-requests/booking-request-correction-editor";
import { BookingChangeRequestsPanel } from "@/components/admin/booking-requests/booking-change-requests-panel";
import { PolicyExceptionRequestsPanel } from "@/components/admin/booking-requests/policy-exception-requests-panel";
import { PublicBookingRequestsPanel } from "@/components/admin/booking-requests/public-booking-requests-panel";
import * as refusals from "@/components/admin/booking-requests/booking-request-refusals";
import { MEMBER_SEARCH_FORBIDDEN_REASON, MEMBER_SEARCH_UNAUTHORISED_REASON } from "@/hooks/member-search-refusal";
import { ADMIN_FORBIDDEN_SAVE_REASON } from "@/components/admin/view-only-action";
import { CORRECTION_NOT_RELOADED_MESSAGE, REQUEST_APPROVAL_NOT_COMPLETED_MESSAGE } from "@/lib/booking-request-write-copy";
import { CLUB_FORMAT_TEST } from "./support/club-format-fixture";
import { TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response";

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => <a href={href}>{children}</a>,
}));
// Radix Select needs jsdom polyfills, so the pricing mode is a native select.
vi.mock("@/components/ui/select", () => ({
  Select: ({ children, value, onValueChange }: { children: ReactNode; value?: string; onValueChange?: (next: string) => void }) => (
    <select data-testid="select" value={value} onChange={(event) => onValueChange?.(event.target.value)}>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ children, value }: { children: ReactNode; value: string }) => <option value={value}>{children}</option>,
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn(), error: vi.fn() } }));
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ hutLeaderLabel: "Hut Leader" }),
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const bare403 = () => Response.json({ error: "Forbidden" }, { status: 403 });
const refused401 = () => Response.json({ error: "Unauthorized" }, { status: 401 });
const fault = () => Response.json({ error: "PrismaClientKnownRequestError" }, { status: 500 });
const page200 = () => new Response("<html></html>", { status: 200 });
const busy = () => Response.json({ error: TRANSACTION_CONTENDED_MESSAGE }, { status: 503 });
const WORDED = "Two-factor verification required";
const worded403 = () => Response.json({ error: WORDED }, { status: 403 });
const dropped = () => {
  throw new TypeError("Failed to fetch");
};

/** GETs answer `rows`; every write (and the member search) answers `answer`. */
function serve(rows: unknown[], answer: () => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if ((init?.method ?? "GET") !== "GET" || url.startsWith("/api/admin/members?")) return answer();
      return Response.json({ data: rows });
    }),
  );
}

describe.each([
  ["approvals", <BookingApprovalsPanel key="a" />, refusals.APPROVALS_VIEW_FORBIDDEN],
  ["change requests", <BookingChangeRequestsPanel key="c" />, refusals.CHANGE_REQUESTS_VIEW_FORBIDDEN],
  ["exceptions", <PolicyExceptionRequestsPanel key="e" />, refusals.EXCEPTIONS_VIEW_FORBIDDEN],
  ["public requests", <PublicBookingRequestsPanel key="p" />, refusals.REQUESTS_VIEW_FORBIDDEN],
])("%s load", (_name, panel, viewForbidden) => {
  it("keeps a worded 403", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => worded403()));
    render(panel);
    expect(await screen.findByText(WORDED)).toBeInTheDocument();
  });

  it("names the permission on a bare 403", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => bare403()));
    render(panel);
    expect(await screen.findByText(viewForbidden)).toBeInTheDocument();
  });
});

const guest = { firstName: "Mr", lastName: "Teacher", ageTier: "ADULT" };
const schoolRequest = {
  id: "req-1", type: "SCHOOL", status: "VERIFIED", schoolName: "Demo High School", lodgeId: null, lodgeName: null,
  otherLodgeId: null, otherLodgeName: null, suggestedGuestNightRates: {}, exclusivityRequested: false,
  requestedByMemberId: null, requestedByMemberName: null, cateringPreference: "CATERED",
  teachers: [{ firstName: "Mr", lastName: "Teacher", email: "t@example.org" }], linkedGuestMembers: [],
  contactFirstName: "Ada", contactLastName: "Lovelace", contactEmail: "ada@example.org", contactPhone: null,
  checkIn: "2026-08-01", checkOut: "2026-08-03", guests: [guest], schoolGroupSoftCap: 25, pendingAdultCount: 0,
  message: null, indicativePriceCents: 10000, priceCents: 10000, verifiedAt: "2026-07-01T00:00:00.000Z",
  pricedAt: null, pricedByMemberId: null, pricedByMemberName: null, reviewedAt: null, reviewedByMemberId: null,
  reviewedByMemberName: null, declineReason: null, convertedBookingId: null, attendeesConfirmedAt: null,
  convertedMemberId: null, heldBookingId: null, acceptedQuoteOptionId: null, acceptedPriceCents: null,
  acceptedAt: null, responseMessage: null, responseMessageAt: null, createdAt: "2026-06-01T00:00:00.000Z",
  latestQuote: {
    id: "quote-1", version: 1, status: "DRAFT", pricingMode: "OVERALL_TOTAL", createdAt: "2026-07-01T00:00:00.000Z",
    sentAt: null, respondedAt: null, expiresAt: null, responseMessage: null,
    options: [{ id: "CATERED", label: "Catered", totalCents: 10000, guestNightRates: [] }],
  },
};

async function press(name: RegExp) {
  const button = (await screen.findAllByRole("button", { name }))[0];
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

type Site = [name: string, row: object, act: () => Promise<void>, unconfirmed: string];
const publicSites: Site[] = [
  ["save quote", schoolRequest, () => press(/^Save quote$/), refusals.QUOTE_SAVE_UNCONFIRMED],
  ["send quote", schoolRequest, () => press(/^Send quote$/), refusals.QUOTE_SEND_UNCONFIRMED],
  ["hold slots", schoolRequest, () => press(/^Hold slots$/), refusals.HOLD_UNCONFIRMED],
  [
    "release hold",
    { ...schoolRequest, heldBookingId: "bk-1" },
    async () => {
      await press(/^Release hold$/);
      await press(/^Confirm release$/);
    },
    refusals.RELEASE_UNCONFIRMED,
  ],
  ["approve", schoolRequest, () => press(/^Approve & invoice school$/), refusals.APPROVE_UNCONFIRMED],
  [
    "decline",
    schoolRequest,
    async () => {
      await press(/^Decline$/);
      await press(/^Decline and email requester$/);
    },
    refusals.DECLINE_UNCONFIRMED,
  ],
  [
    "re-send attendee link",
    { ...schoolRequest, status: "CONVERTED", convertedBookingId: "bk-1" },
    () => press(/^Re-send attendee confirmation link$/),
    refusals.RESEND_LINK_UNCONFIRMED,
  ],
];

describe.each(publicSites)("public request: %s", (_name, row, act, unconfirmed) => {
  it.each([
    ["a worded 403", worded403, WORDED],
    ["a bare 403", bare403, ADMIN_FORBIDDEN_SAVE_REASON],
    ["a server fault", fault, unconfirmed],
    ["a dropped connection", dropped, unconfirmed],
    ["a success that cannot be read", page200, unconfirmed],
  ])("words %s", async (_case, answer, expected) => {
    serve([row], answer as () => Response);
    render(<PublicBookingRequestsPanel />);
    await act();
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});

describe("public request: member search", () => {
  it.each([
    ["a worded 403", worded403, WORDED],
    ["a bare 403", bare403, MEMBER_SEARCH_FORBIDDEN_REASON],
    ["the 401 the search route sends", refused401, MEMBER_SEARCH_UNAUTHORISED_REASON],
    ["a success that cannot be read", page200, "Failed to search members"],
    ["a dropped connection", dropped, "Failed to search members"],
  ])("words %s", async (_case, answer, expected) => {
    serve([schoolRequest], answer as () => Response);
    render(<PublicBookingRequestsPanel />);
    fireEvent.change((await screen.findAllByPlaceholderText("Search member"))[0], { target: { value: "Ada" } });
    await press(/^Search$/);
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});

const person = { id: "m-1", firstName: "Ada", lastName: "Lovelace", email: "ada@example.org" };
const review = {
  id: "booking-1", checkIn: "2026-08-10", checkOut: "2026-08-12", status: "AWAITING_REVIEW", finalPriceCents: 12000,
  memberReviewJustification: null, adminReviewStatus: "PENDING", adminReviewNotes: null, adminReviewedAt: null,
  createdAt: "2026-06-01T00:00:00.000Z", noEmails: false, member: person, adminReviewedBy: null, guests: [],
};
const change = (executesOnApproval: boolean) => ({
  id: "change-1", bookingId: "bk-1", requestedByMemberId: "m-1", status: "REQUESTED", version: 1, executesOnApproval,
  requestedChanges: { requested: { summary: "check-out moved" } }, reason: "Weather.", adminNotes: null,
  internalNotes: null, reviewedAt: null, createdAt: "2026-06-23T10:00:00.000Z", requestedBy: person, reviewedBy: null,
  linkedModification: null,
  booking: {
    id: "bk-1", checkIn: "2026-06-10T00:00:00.000Z", checkOut: "2026-06-12T00:00:00.000Z", status: "COMPLETED",
    finalPriceCents: 12000, member: person, payment: null,
  },
});
const exception = {
  source: "MODIFICATION", id: "exc-1", status: "REQUESTED", createdAt: "2026-06-01T10:00:00.000Z", version: 3,
  bookingId: "bk-1", lodgeId: "lodge-1", requestedBy: person, reviewedBy: null, reviewedAt: null,
  memberMessage: "Please.", proposalHash: "abc", aggregateCapacityMode: "HOLD", reasonCodes: ["MINIMUM_STAY"],
  policyRefs: [], affectedNights: ["2026-08-01"], proposedCheckIn: "2026-08-01", proposedCheckOut: "2026-08-02",
  proposedGuestCount: 1,
};

const otherSites: [name: string, row: object, panel: ReactElement, act: () => Promise<void>, faultSentence: string][] = [
  [
    "booking approval",
    review,
    <BookingApprovalsPanel key="a" />,
    async () => {
      await press(/^Approve$/);
      await press(/^Approve and email member$/);
    },
    refusals.DECISION_UNCONFIRMED,
  ],
  [
    "change request decision",
    change(false),
    <BookingChangeRequestsPanel key="c" />,
    async () => {
      fireEvent.change(await screen.findByLabelText(/Explanation for the member/), { target: { value: "Noted." } });
      await press(/Acknowledge as approved/);
    },
    refusals.DECISION_UNCONFIRMED,
  ],
  [
    "exception decision",
    exception,
    <PolicyExceptionRequestsPanel key="e" />,
    async () => {
      await press(/Decide this request/);
      fireEvent.click(screen.getByLabelText(/I have read the proposal above/));
      await press(/Approve and apply/);
    },
    refusals.DECISION_UNCONFIRMED,
  ],
];

describe.each(otherSites)("%s", (_name, row, panel, act, unconfirmed) => {
  it.each([
    ["a worded 403", worded403, WORDED],
    ["a bare 403", bare403, ADMIN_FORBIDDEN_SAVE_REASON],
    ["a server fault", fault, unconfirmed],
    ["a dropped connection", dropped, unconfirmed],
    ["a success that cannot be read", page200, unconfirmed],
  ])("words %s", async (_case, answer, expected) => {
    serve([row], answer as () => Response);
    render(panel);
    await act();
    expect(await screen.findByText(expected, { exact: false })).toBeInTheDocument();
  });
});

describe("finished-stay figures preview", () => {
  it.each([
    ["a worded 403", worded403, WORDED],
    ["a bare 403", bare403, refusals.FIGURES_PREVIEW_FORBIDDEN],
    ["a server fault", fault, "Could not work out the figures for this change"],
    ["a success that cannot be read", page200, "Could not work out the figures for this change"],
    ["a busy 503", busy, TRANSACTION_CONTENDED_MESSAGE],
  ])("words %s", async (_case, answer, expected) => {
    serve([change(true)], answer as () => Response);
    render(<BookingChangeRequestsPanel />);
    await press(/Check the figures/);
    expect(await screen.findByText(expected, { exact: false })).toBeInTheDocument();
  });
});

describe("request correction", () => {
  const request: CorrectableBookingRequest = {
    id: "req-1", type: "GENERAL", version: 4, checkIn: "2026-08-10T00:00:00.000Z",
    checkOut: "2026-08-12T00:00:00.000Z", contactFirstName: "Ann", contactLastName: "Baker",
    contactEmail: "ann@example.org", contactPhone: null, schoolName: null, teachers: [], pendingAdultCount: 0,
    pendingAdultsWriteEnabled: true, cateringPreference: null, heldBookingId: null, linkedGuestMembers: [],
    guests: [{ firstName: "Ann", lastName: "Baker", ageTier: "ADULT" }],
  };

  it.each([
    ["a worded 403", worded403, WORDED],
    ["a bare 403", bare403, ADMIN_FORBIDDEN_SAVE_REASON],
    ["a server fault", fault, refusals.CORRECTION_UNCONFIRMED],
    ["a busy 503", busy, TRANSACTION_CONTENDED_MESSAGE],
    ["a dropped connection", dropped, refusals.CORRECTION_UNCONFIRMED],
    ["a success that cannot be read", page200, refusals.CORRECTION_UNCONFIRMED],
  ])("words %s", async (_case, answer, expected) => {
    serve([], answer as () => Response);
    const onError = vi.fn();
    render(<BookingRequestCorrectionEditor request={request} disabled={false} onCorrected={vi.fn()} onError={onError} />);
    await press(/^Correct this request$/);
    fireEvent.change(await screen.findByLabelText("Why are you correcting it?"), { target: { value: "Dates." } });
    await press(/^Save correction$/);
    await waitFor(() => expect(onError).toHaveBeenCalledWith(expected));
  });
});

const wholeLodge = {
  ...schoolRequest, type: "GENERAL", schoolName: null, teachers: [],
  requestedByMemberId: "m-1", requestedByMemberName: "Ada Lovelace", exclusivityRequested: true,
};
const fullLodge = () => Response.json({ error: "The lodge is at capacity", fullNights: ["2026-08-01"] }, { status: 409 });

async function approveWholeLodge(label: RegExp, value: string) {
  fireEvent.change(await screen.findByLabelText(label, { selector: "input" }), { target: { value } });
  await press(/^Approve & hold the whole lodge$/);
}

describe("public request: the screen's own refusals keep their words", () => {
  it.each<[name: string, row: object, act: () => Promise<void>, expected: RegExp]>([
    [
      "a missing guest-night rate",
      schoolRequest,
      async () => {
        const mode = (await screen.findAllByTestId("select")).find((node) => node.textContent?.includes("Per guest-night"));
        fireEvent.change(mode!, { target: { value: "PER_GUEST_NIGHT" } });
        await press(/^Save quote$/);
      },
      /catered ADULT non-member rate/,
    ],
    ["a headcount that is not whole", wholeLodge, () => approveWholeLodge(/guests to price|headcount/i, "0"), /Enter a whole number of guests to price/],
    ["a price override that is not money", wholeLodge, () => approveWholeLodge(/Total price override/, "abc"), /the price override/],
    ["a full lodge on hold", schoolRequest, () => press(/^Hold slots$/), /The lodge is at capacity for:/],
    ["a full lodge on approve", schoolRequest, () => press(/^Approve & invoice school$/), /The lodge is at capacity for:/],
  ])("words %s", async (_case, row, act, expected) => {
    serve([row], fullLodge);
    render(<PublicBookingRequestsPanel />);
    await act();
    expect(await screen.findByText(expected)).toBeInTheDocument();
  });
});

describe("exception decision: the hosting override question", () => {
  it("asks the officer to confirm the private override", async () => {
    serve([exception], () =>
      Response.json(
        {
          error: "Other bookings would lose cover.",
          code: "SAME_OWNER_COVERAGE_OVERRIDE_REQUIRED",
          requiresOverrideReason: true,
          strandedStateKey: `v1:${"a".repeat(64)}`,
          strandedBookings: [{ bookingId: "bk-2", reference: "BK-2", lodgeName: "Lodge", nights: ["2026-08-01"] }],
        },
        { status: 409 },
      ),
    );
    render(<PolicyExceptionRequestsPanel />);
    await press(/Decide this request/);
    fireEvent.click(screen.getByLabelText(/I have read the proposal above/));
    await press(/Approve and apply/);
    expect(
      await screen.findByText("Review the affected bookings and nights, then explicitly confirm the private override."),
    ).toBeInTheDocument();
  });
});

describe("request correction: what follows a save", () => {
  it("keeps the saved-but-held-beds sentence on the real panel after its reload", async () => {
    const sentence = "The correction was saved, but this request's held beds could not be released.";
    const general = {
      ...schoolRequest, type: "GENERAL", schoolName: null, teachers: [], version: 4, pendingAdultsWriteEnabled: true,
    };
    serve([general], () => Response.json({ error: sentence, corrected: true }, { status: 409 }));
    render(<PublicBookingRequestsPanel />);
    await press(/^Correct this request$/);
    fireEvent.change(await screen.findByLabelText("Why are you correcting it?"), { target: { value: "Dates." } });
    await press(/^Save correction$/);
    expect(await screen.findByText(sentence)).toBeInTheDocument();
    // The reload has finished (the card is back) and the sentence still stands.
    await screen.findByRole("button", { name: "Correct this request" });
    expect(screen.getByText(sentence)).toBeInTheDocument();
  });

  it("gives the next step when the saved request could not be reloaded", () => {
    const body = { error: CORRECTION_NOT_RELOADED_MESSAGE };
    expect(refusals.correction(Response.json(body, { status: 500 }), body)).toBe(
      `${CORRECTION_NOT_RELOADED_MESSAGE}. Reload the queue and check this request before saving again.`,
    );
  });
});

const reply = (status: number, body: unknown) => Response.json(body, { status });

describe("the writers the panels share", () => {
  it.each([
    "review", "quoteSend", "holdSlots", "releaseHold", "approve", "decline", "changeDecision", "exceptionDecision",
  ] as const)("%s keeps the route's busy 503", (write) => {
    expect(refusals[write](busy(), { error: TRANSACTION_CONTENDED_MESSAGE }, CLUB_FORMAT_TEST).message).toBe(TRANSACTION_CONTENDED_MESSAGE);
  });

  it.each(["changeDecision", "exceptionDecision"] as const)("%s keeps the route's still-pending 500", (write) => {
    const stuck = { error: REQUEST_APPROVAL_NOT_COMPLETED_MESSAGE, keptPending: true };
    expect(refusals[write](reply(500, stuck), stuck).message).toBe(
      `${REQUEST_APPROVAL_NOT_COMPLETED_MESSAGE} Reload the queue and check it before trying again.`,
    );
  });

  it("says when a refused exception decision was kept pending", () => {
    const kept = { error: "The lodge is full.", keptPending: true };
    expect(refusals.exceptionDecision(reply(409, kept), kept).message).toBe("The lodge is full. The request is still pending.");
  });

  it("keeps a saved correction's own sentence at any status", () => {
    const saved = { error: "The correction was saved, but check the hold.", corrected: true };
    expect(refusals.correction(reply(500, saved), saved)).toBe(saved.error);
    expect(refusals.correction(reply(409, { corrected: true }), { corrected: true })).toBe(refusals.CORRECTION_SAVED_UNFINISHED);
    expect(refusals.correction(fault(), { error: "x" })).toBe(refusals.CORRECTION_UNCONFIRMED);
  });
});
