// @vitest-environment jsdom

/**
 * #4942 — what the member SEES when the connection drops on the review step.
 *
 * The hook tests pin the busy flags; this pins the screen they drive. Before
 * the fix a rejected create left "Creating booking..." on a disabled button,
 * Save as Draft greyed out beside it, and nothing in the alert region. The
 * member's only way out was to reload and lose everything they had typed.
 */
import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GuestData } from "@/components/guest-form";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";

const routerMocks = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMocks,
  useSearchParams: () => new URLSearchParams(),
}));

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    data: { user: { id: "member-1", role: "MEMBER", accessRoles: [] } },
  }),
}));

vi.mock("@/lib/access-roles", () => ({ hasAdminAccess: () => false }));

vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ lodgeCapacity: 20 }),
}));

// The calendar and guest form have their own tests; these buttons drive the
// wizard the way a member would.
vi.mock("@/components/booking-calendar", () => ({
  BookingCalendar: ({ onDateSelect }: { onDateSelect: (ci: string, co: string) => void }) => (
    <button onClick={() => onDateSelect("2026-07-10", "2026-07-12")}>pick test dates</button>
  ),
}));

vi.mock("@/components/guest-form", () => ({
  GuestForm: ({ onGuestsChange }: { onGuestsChange: (guests: GuestData[]) => void }) => (
    <button
      onClick={() =>
        onGuestsChange([
          {
            firstName: "Jo",
            lastName: "Member",
            ageTier: "ADULT",
            isMember: true,
            memberId: "member-1",
          },
        ])
      }
    >
      add test guest
    </button>
  ),
}));

vi.mock("@/components/promo-code-input", () => ({ PromoCodeInput: () => null }));
vi.mock("@/components/time-picker", () => ({ TimePicker: () => null }));
vi.mock("sonner", () => ({ toast: { info: vi.fn() } }));

import BookPage from "@/app/(authenticated)/book/page";

function jsonResponse(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 400, json: async () => body } as Response;
}

/** `createRejects` counts how many create posts lose their reply; `firstCheck` answers the first call to one of the date checks. */
function stubFetch(opts: {
  quoteRejects?: number;
  createRejects?: number;
  firstCheck?: { address: string; answer: () => Response };
}) {
  let firstCheck = opts.firstCheck;
  let quoteRejects = opts.quoteRejects ?? 0;
  let createRejects = opts.createRejects ?? 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: { method?: string }) => {
      const u = String(url);
      if (firstCheck && u.includes(firstCheck.address)) {
        const { answer } = firstCheck;
        firstCheck = undefined;
        return answer();
      }
      if (u.includes("/api/lodges")) {
        return jsonResponse({ lodges: [{ id: "lodge-1", name: "Alpine Lodge", active: true }] });
      }
      if (u.includes("/api/bookings/quote")) {
        if (quoteRejects > 0) {
          quoteRejects -= 1;
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse({
          guests: [{ ageTier: "ADULT", isMember: true, nights: 2, priceCents: 4000 }],
          totalPriceCents: 4000,
        });
      }
      if (u.endsWith("/api/bookings") && init?.method === "POST") {
        if (createRejects > 0) {
          createRejects -= 1;
          throw new TypeError("Failed to fetch");
        }
        return jsonResponse({ id: "booking-1", status: "PAYMENT_PENDING" });
      }
      if (u.includes("/api/payments/options")) {
        return jsonResponse({
          methods: {
            stripe: { enabled: true, default: true },
            internetBanking: { enabled: false },
          },
          groupBookingsEnabled: false,
        });
      }
      if (u.includes("/api/availability/check")) {
        return jsonResponse({ minAvailable: 10, nightDetails: [] });
      }
      if (u.includes("/api/booking-policies/check")) return jsonResponse({ valid: true });
      if (u.includes("/api/member/subscription-status")) {
        return jsonResponse({
          status: "PAID",
          seasonDisplay: "2026",
          invoiceUrl: null,
          invoiceNumber: null,
        });
      }
      if (u.includes("/api/members/family")) return jsonResponse({ familyMembers: [] });
      if (u.includes("/api/booking-messages")) return jsonResponse({ messages: {} });
      if (u.includes("/api/bookings/rooms")) return jsonResponse({ enabled: false, rooms: [] });
      if (u.includes("/api/work-parties/active")) return jsonResponse({ events: [] });
      if (u.includes("/api/promo-codes/available")) return jsonResponse([]);
      return jsonResponse({}, false);
    }),
  );
}

async function advanceToGuestsStep() {
  render(<BookPage />);
  fireEvent.click(await screen.findByText("pick test dates"));
  fireEvent.click(await screen.findByText("add test guest"));
}

beforeEach(() => {
  routerMocks.push.mockReset();
  vi.stubGlobal("scrollTo", vi.fn());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const NOT_CHECKED = "could not be checked. Check your connection, then choose the dates again. If this keeps happening, reload the page.";
const TOO_MANY = "because too many checks were made in a short time. Wait a minute, then choose the dates again.";

/**
 * ALP-1186: the guests step with no warning reads as "these dates are fine", so
 * every check that did not answer keeps the member on the dates and says which.
 */
describe.each([
  {
    check: "the check for free beds",
    address: "/api/availability/check",
    notChecked: `The free beds for these dates ${NOT_CHECKED}`,
    tooMany: `We could not check the free beds for these dates, ${TOO_MANY}`,
    noAnswer: { minAvailable: 10 },
  },
  {
    check: "the check of the booking rules",
    address: "/api/booking-policies/check",
    notChecked: `The booking rules for these dates ${NOT_CHECKED}`,
    tooMany: `We could not check the booking rules for these dates, ${TOO_MANY}`,
    noAnswer: {},
  },
])("$check is refused or cannot be read", ({ address, notChecked, tooMany, noAnswer }) => {
  it.each<[string, () => Response, string]>([
    ["a 403 with a reason", () => Response.json({ error: "Two-factor verification required" }, { status: 403 }), "Two-factor verification required"],
    ["a 403 with no reason", () => Response.json({ error: "Forbidden" }, { status: 403 }), notChecked],
    ["a 429", () => Response.json({ error: "Too many requests. Please try again later." }, { status: 429 }), tooMany],
    ["a 500", () => Response.json({ error: "Internal server error" }, { status: 500 }), notChecked],
    ["a 502 that is not JSON", () => new Response("<html>Bad gateway</html>", { status: 502 }), notChecked],
    ["a 200 that is not JSON", () => new Response("<html>Sign in to the wifi</html>"), notChecked],
    ["a 200 with no answer in it", () => Response.json(noAnswer), notChecked],
    ["a dropped connection", () => { throw new TypeError("Failed to fetch"); }, notChecked],
  ])("%s: stays on the dates, says so, and takes the same dates again", async (_name, answer, says) => {
    stubFetch({ firstCheck: { address, answer } });
    render(<BookPage />);
    fireEvent.click(await screen.findByText("pick test dates"));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(says));
    expect(screen.queryByText("add test guest")).not.toBeInTheDocument();
    fireEvent.click(screen.getByText("pick test dates"));
    expect(await screen.findByText("add test guest")).toBeEnabled();
    expect(screen.getByRole("alert")).toBeEmptyDOMElement();
  });
});

// A rule is only "not met" when the reply says so and says why.
it.each([
  ["a reason but no verdict", { message: "Saturday stays need two nights." }],
  ["a verdict but no reason", { valid: false, message: null }],
])("does not take %s as an answer from the booking rules", async (_name, body) => {
  stubFetch({ firstCheck: { address: "/api/booking-policies/check", answer: () => Response.json(body) } });
  render(<BookPage />);
  fireEvent.click(await screen.findByText("pick test dates"));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe(`The booking rules for these dates ${NOT_CHECKED}`));
  expect(screen.queryByText("add test guest")).not.toBeInTheDocument();
});

it("still shows the club's own rule when the dates do not meet it", async () => {
  stubFetch({
    firstCheck: {
      address: "/api/booking-policies/check",
      answer: () => Response.json({ valid: false, message: "Saturday stays need two nights.", exceptionReview: null }),
    },
  });
  render(<BookPage />);
  fireEvent.click(await screen.findByText("pick test dates"));
  await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Saturday stays need two nights."));
  expect(screen.queryByText("add test guest")).not.toBeInTheDocument();
});

describe("the booking wizard after a dropped connection (#4942)", () => {
  it("re-enables the review step's buttons and announces the unknown outcome", async () => {
    stubFetch({ createRejects: 1 });
    await advanceToGuestsStep();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(await screen.findByRole("button", { name: "Continue to Payment" }));

    // The message reaches the alert region, so a screen reader announces it.
    // The region is permanently mounted (#4945), so it exists, empty, before
    // the reply arrives: wait for the text, not for the region.
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        unverifiedWriteMessage(
          "your booking was created",
          "Open My Bookings to check before trying again.",
        ),
      ),
    );
    const create = screen.getByRole("button", { name: "Continue to Payment" });
    expect(create).toBeEnabled();
    expect(screen.getByRole("button", { name: "Save as Draft" })).toBeEnabled();

    // And the same press works once the connection is back.
    fireEvent.click(create);
    expect(await screen.findByText("Complete Payment")).toBeInTheDocument();
  });

  it("re-enables the guests step's Continue after the quote fails", async () => {
    stubFetch({ quoteRejects: 1 });
    await advanceToGuestsStep();
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "We could not calculate the price. Check your connection and try again.",
      ),
    );
    const next = screen.getByRole("button", { name: "Continue" });
    expect(next).toBeEnabled();

    fireEvent.click(next);
    expect(
      await screen.findByRole("button", { name: "Continue to Payment" }),
    ).toBeInTheDocument();
  });
});
