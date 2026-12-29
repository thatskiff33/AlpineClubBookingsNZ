// @vitest-environment jsdom

/**
 * #4950 — the wizard keeps the member's work in this tab and brings it back
 * after the profile detour the guests step sends them on, or a refresh.
 *
 * Each case drives the real hook against a stubbed API. A "return" is a fresh
 * mount over whatever the previous mount left in `sessionStorage`, which is
 * exactly what following a link out of `/book` and back does.
 */
import { act, cleanup, renderHook, waitFor } from "@/lib/__tests__/support/club-time-render";
import { frozenTestNow } from "@/lib/__tests__/helpers/clock";
import { madeUpPressKey } from "@/lib/__tests__/support/made-up-press-key";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearWizardWork,
  loadWizardWork,
  saveWizardWork,
  type SavedWizardWork,
} from "@/lib/booking-wizard-work";

const navigation = vi.hoisted(() => ({
  searchParams: new URLSearchParams(),
  push: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: navigation.push, replace: vi.fn() }),
  useSearchParams: () => navigation.searchParams,
}));

const signIn = vi.hoisted(() => {
  const answered = {
    data: { user: { id: "member-1", role: "MEMBER", accessRoles: [] } },
    status: "authenticated",
  };
  return {
    answered,
    unanswered: { data: undefined, status: "loading" },
    failed: { data: null, status: "unauthenticated" },
    /** What `useSession` says now; a test that changes it re-renders. */
    current: answered as { data: unknown; status: string },
  };
});
vi.mock("next-auth/react", () => ({
  signOut: vi.fn(async () => undefined),
  useSession: () => signIn.current,
}));

vi.mock("@/lib/access-roles", () => ({
  hasAdminAccess: () => false,
  hasAccessRole: () => true,
}));

vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ lodgeCapacity: 20 }),
}));

const lodgeOptions = vi.hoisted(() => ({
  lodges: [
    { id: "lodge-a", name: "Lodge A" },
    { id: "lodge-b", name: "Lodge B" },
  ],
}));
vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({ lodges: lodgeOptions.lodges, loading: false }),
}));

vi.mock("sonner", () => ({ toast: { info: vi.fn() } }));

import { signOutMember } from "@/lib/member-sign-out";
import { stayNotChecked } from "@/lib/stay-check-refusal-copy";
import { useBookingWizard } from "@/app/(authenticated)/book/_hooks/use-booking-wizard";
import { MEMBER_WAIT_LIMIT_MS } from "@/app/(authenticated)/book/_hooks/use-wizard-work-persistence";

const STORAGE_KEY = "booking-wizard-work";

function jsonResponse(body: unknown, ok = true) {
  return { ok, status: ok ? 200 : 400, json: async () => body } as Response;
}

/** Relative to the frozen clock (2026-07-01): future dates. */
const CHECK_IN = "2026-08-01";
const CHECK_OUT = "2026-08-03";

const SELF = {
  firstName: "Jo",
  lastName: "Member",
  ageTier: "ADULT" as const,
  isMember: true,
  memberId: "member-1",
};
const FRIEND = {
  firstName: "Sam",
  lastName: "Friend",
  ageTier: "ADULT" as const,
  isMember: false,
};

function savedWork(overrides: Partial<SavedWizardWork> = {}): SavedWizardWork {
  return {
    memberId: "member-1",
    lodgeId: "lodge-b",
    checkIn: CHECK_IN,
    checkOut: CHECK_OUT,
    step: "guests",
    guests: [SELF, FRIEND],
    notes: "Arriving after dark",
    perGuestDatesEnabled: false,
    multiDateRangesEnabled: false,
    expectedArrivalTime: null,
    requestedRoomId: null,
    cancelIfGuestsBumped: false,
    groupTrip: false,
    groupPaymentMode: "EACH_PAYS_OWN",
    memberReviewJustification: "",
    useCredit: false,
    attendingWorkParty: false,
    selectedWorkPartyEventId: null,
    waitlistAlternateLodgeIds: [],
    selfSeedSettled: true,
    attemptKey: null,
    ...overrides,
  };
}

function storedRecord(): Record<string, unknown> | null {
  const raw = window.sessionStorage.getItem(STORAGE_KEY);
  return raw === null ? null : (JSON.parse(raw) as Record<string, unknown>);
}

function stubFetch({
  policyValid = true,
  internetBanking = false,
  subscriptionStatus = "PAID",
  rooms = null,
  bookingsReply = null,
  exceptionReply = null,
  availabilityDelayMs = 0,
  workPartyJoin = null,
  availabilityReplies = [],
  policyReplies = [],
  subscriptionAnswers = null,
  familyAnswers = null,
  quoteReplies = [],
  removalAnswers = null,
}: {
  /** Holds the family list until this settles. */
  familyAnswers?: Promise<void> | null;
  /** Answers the first prices asked for, before the ordinary one. */
  quoteReplies?: Array<() => Response>;
  /** Holds "Remove me from this booking" until this settles. */
  removalAnswers?: Promise<void> | null;
  /** Answers the first checks of the dates get, before the ordinary one. */
  availabilityReplies?: Array<() => Response>;
  policyReplies?: Array<() => Response>;
  /** Holds the subscription answer until this settles. */
  subscriptionAnswers?: Promise<void> | null;
  /** What `GET /api/work-parties/wp-1` answers a Join visit, or null for a 404. */
  workPartyJoin?: { lodgeId: string; checkIn: string; checkOut: string } | null;
  policyValid?: boolean;
  /** How long the availability check takes to answer. */
  availabilityDelayMs?: number;
  internetBanking?: boolean;
  subscriptionStatus?: string;
  /** Rooms the lodge offers for a request, or null for room requests off. */
  rooms?: Array<{ id: string; name: string; bedCount: number }> | null;
  /** Replaces the answer to every create, waitlist and draft call. */
  bookingsReply?: Response | null;
  exceptionReply?: (() => Response | Promise<Response>) | null;
} = {}) {
  const calls: Array<{ url: string; body: unknown }> = [];
  const nextAvailability = [...availabilityReplies];
  const nextPolicy = [...policyReplies];
  const nextQuote = [...quoteReplies];
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const u = String(url);
    calls.push({
      url: u,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (u.includes("/guests/guest-")) {
      await removalAnswers;
      return jsonResponse({});
    }
    if (u.includes("/api/members/family")) {
      await familyAnswers;
      return jsonResponse({
        familyMembers: [
          {
            id: "member-1",
            firstName: "Jo",
            lastName: "Member",
            ageTier: "ADULT",
            relationship: "self",
            canLogin: true,
            canBeBooked: true,
            missingFields: [],
          },
        ],
      });
    }
    if (u.includes("/api/payments/options")) {
      return jsonResponse({
        methods: {
          stripe: { enabled: true, default: true },
          internetBanking: { enabled: internetBanking },
        },
        groupBookingsEnabled: false,
      });
    }
    if (u.includes("/api/member/subscription-status")) {
      await subscriptionAnswers;
      return jsonResponse({
        status: subscriptionStatus,
        seasonDisplay: "2026",
        invoiceUrl: null,
        invoiceNumber: null,
      });
    }
    if (u.includes("/api/booking-messages")) return jsonResponse({ messages: {} });
    if (u.includes("/api/bookings/rooms")) {
      return jsonResponse({ enabled: rooms !== null, rooms: rooms ?? [] });
    }
    if (u.includes("/api/availability/check")) {
      if (availabilityDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, availabilityDelayMs));
      }
      const next = nextAvailability.shift();
      return next ? next() : jsonResponse({ lodgeCapacity: 20, nightDetails: [] });
    }
    if (u.includes("/api/booking-policies/check")) {
      const next = nextPolicy.shift();
      return next ? next() : jsonResponse({ valid: policyValid, message: "Choose different dates" });
    }
    if (u.includes("/api/bookings/quote")) {
      const next = nextQuote.shift();
      if (next) return next();
      return jsonResponse({
        totalPriceCents: 20000,
        availableCreditCents: 0,
        guests: [],
      });
    }
    if (u.includes("/api/promo-codes/available")) return jsonResponse([]);
    if (u.includes("/api/work-parties/active")) return jsonResponse({ events: [] });
    if (u.endsWith("/api/work-parties/wp-1")) {
      return workPartyJoin
        ? jsonResponse({
            workParty: {
              id: "wp-1",
              name: "Spring Working Bee",
              lodgeId: workPartyJoin.lodgeId,
              join: { checkIn: workPartyJoin.checkIn, checkOut: workPartyJoin.checkOut },
            },
          })
        : jsonResponse({ error: "Not found" }, false);
    }
    if (u.endsWith("/api/bookings")) {
      return (
        bookingsReply ??
        jsonResponse({ id: "booking-1", status: "PENDING", finalPriceCents: 20000 })
      );
    }
    if (u.includes("/api/bookings/exception-requests")) {
      return exceptionReply
        ? exceptionReply()
        : jsonResponse({ id: "request-1", proposal: {}, capacityHeld: false });
    }
    return jsonResponse({}, false);
  });
  vi.stubGlobal("fetch", fetchMock);
  return calls;
}

beforeEach(() => {
  window.sessionStorage.clear();
  signIn.current = signIn.answered;
  navigation.searchParams = new URLSearchParams();
  lodgeOptions.lodges = [
    { id: "lodge-a", name: "Lodge A" },
    { id: "lodge-b", name: "Lodge B" },
  ];
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the booking wizard keeps the member's work in this tab (#4950)", () => {
  it("saves the inputs as they change, and nothing fetched or priced", async () => {
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await act(async () => {
      result.current.handleLodgeChange("lodge-b");
    });
    await act(async () => {
      await result.current.handleDateSelect(CHECK_IN, CHECK_OUT);
    });
    act(() => {
      result.current.handleGuestsChange([SELF, FRIEND]);
      result.current.setNotes("Arriving after dark");
    });

    await waitFor(() =>
      expect(storedRecord()).toMatchObject({
        memberId: "member-1",
        lodgeId: "lodge-b",
        checkIn: CHECK_IN,
        checkOut: CHECK_OUT,
        step: "guests",
        guests: [SELF, FRIEND],
        notes: "Arriving after dark",
      }),
    );
    const stored = JSON.stringify(storedRecord());
    for (const derived of ["priceQuote", "Cents", "promo", "availableCredit", "familyMembers"]) {
      expect(stored).not.toContain(derived);
    }
  });

  it("flushes the latest edit on the profile detour and restores after remount", async () => {
    stubFetch();
    const first = renderHook(() => useBookingWizard());
    await act(async () => first.result.current.handleLodgeChange("lodge-b"));
    await act(async () => first.result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    act(() => {
      first.result.current.handleGuestsChange([SELF, FRIEND]);
      first.result.current.setNotes("Last edit before profile");
    });
    first.unmount(); // before the debounce completes
    const returned = renderHook(() => useBookingWizard());
    await waitFor(() => expect(returned.result.current.step).toBe("guests"));
    expect(returned.result.current.guests).toEqual([SELF, FRIEND]);
    expect(returned.result.current.notes).toBe("Last edit before profile");
  });

  it("does not write guest details back after sign-out, even on pagehide or unmount", async () => {
    saveWizardWork(savedWork());
    stubFetch();
    const mounted = renderHook(() => useBookingWizard());
    await waitFor(() => expect(mounted.result.current.step).toBe("guests"));
    act(() => mounted.result.current.setNotes("Pending edit"));
    await act(async () => signOutMember({ redirect: false }));
    act(() => window.dispatchEvent(new Event("pagehide")));
    mounted.unmount();
    expect(storedRecord()).toBeNull();
    const returned = renderHook(() => useBookingWizard());
    await waitFor(() => expect(returned.result.current.familyMembersLoaded).toBe(true));
    expect(returned.result.current.checkIn).toBeNull();
    expect(returned.result.current.guests).not.toContainEqual(FRIEND);
  });

  it("keeps chosen per-guest nights and review choices without restoring derived state", async () => {
    const guests = [SELF, { ...FRIEND, nights: [CHECK_IN] }];
    saveWizardWork(savedWork({
      guests,
      multiDateRangesEnabled: true,
      expectedArrivalTime: "18:00",
      requestedRoomId: "room-1",
      cancelIfGuestsBumped: true,
      groupTrip: true,
      useCredit: true,
      attendingWorkParty: true,
      selectedWorkPartyEventId: "event-1",
      waitlistAlternateLodgeIds: ["lodge-a"],
    }));
    stubFetch({ rooms: [{ id: "room-1", name: "Room 1", bedCount: 4 }] });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.step).toBe("guests"));
    await waitFor(() => expect(result.current.roomOptions).toHaveLength(1));
    expect(result.current).toMatchObject({
      guests,
      multiDateRangesEnabled: true,
      expectedArrivalTime: "18:00",
      requestedRoomId: "room-1",
      cancelIfGuestsBumped: true,
      groupTrip: true,
      useCredit: true,
      attendingWorkParty: true,
      selectedWorkPartyEventId: "event-1",
      waitlistAlternateLodgeIds: ["lodge-a"],
      priceQuote: null,
    });
  });

  it("drops dates rejected by the current date checks, keeping the party", async () => {
    saveWizardWork(savedWork());
    stubFetch({ policyValid: false });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.error).toBe("Choose different dates"));
    expect(result.current.step).toBe("dates");
    expect(result.current.checkIn).toBeNull();
    expect(result.current.guests).toEqual([SELF, FRIEND]);
  });

  it("brings the work back on return: same step, lodge, dates, party and notes", async () => {
    saveWizardWork(savedWork());
    const calls = stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.step).toBe("guests"));
    expect(result.current.lodgeId).toBe("lodge-b");
    expect(result.current.checkIn).toBe(CHECK_IN);
    expect(result.current.checkOut).toBe(CHECK_OUT);
    expect(result.current.guests).toEqual([SELF, FRIEND]);
    expect(result.current.notes).toBe("Arriving after dark");
    expect(result.current.restoredWorkNotice).toBe("kept");
    // The dates were checked afresh, against the restored lodge.
    expect(
      calls.some(
        (call) =>
          call.url.includes("/api/availability/check") &&
          call.url.includes("lodge-b"),
      ),
    ).toBe(true);
    // The family list is fetched, never restored.
    expect(calls.some((call) => call.url.includes("/api/members/family"))).toBe(true);
    // The member's own self seed does not run over the restored party.
    await waitFor(() => expect(result.current.familyMembersLoaded).toBe(true));
    expect(result.current.guests).toEqual([SELF, FRIEND]);
  });

  it("keeps a party the member emptied, rather than adding them back", async () => {
    saveWizardWork(savedWork({ guests: [], selfSeedSettled: true }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.step).toBe("guests"));
    await waitFor(() => expect(result.current.familyMembersLoaded).toBe(true));
    expect(result.current.guests).toEqual([]);
  });

  it("re-quotes a copy that had reached review, rather than restoring a price", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    const calls = stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.step).toBe("review"));
    expect(result.current.priceQuote).toMatchObject({ totalPriceCents: 20000 });
    expect(calls.filter((call) => call.url.includes("/api/bookings/quote"))).toHaveLength(1);
  });

  it("forgets the work once the booking is submitted, and keeps nothing after", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.priceQuote).toBeTruthy());

    await act(async () => {
      await result.current.handleSubmit();
    });

    expect(storedRecord()).toBeNull();
    act(() => {
      result.current.setNotes("typed after the submit");
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(storedRecord()).toBeNull();
  });

  it("forgets the work once it is saved as a draft", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.priceQuote).toBeTruthy());

    await act(async () => {
      await result.current.handleSaveAsDraft();
    });

    expect(navigation.push).toHaveBeenCalledWith("/bookings/booking-1");
    expect(storedRecord()).toBeNull();
  });

  it("forgets the work once the member joins the waitlist", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.priceQuote).toBeTruthy());

    await act(async () => {
      await result.current.handleJoinWaitlist();
    });

    expect(storedRecord()).toBeNull();
  });

  it("discards a copy that belongs to another member", async () => {
    saveWizardWork(savedWork({ memberId: "member-2" }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(storedRecord()).toBeNull());
    expect(result.current.step).toBe("dates");
    expect(result.current.checkIn).toBeNull();
    expect(result.current.guests).not.toContainEqual(FRIEND);
    expect(result.current.restoredWorkNotice).toBeNull();
  });

  it("discards a copy with an unknown version", async () => {
    window.sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ ...savedWork(), version: 99 }),
    );
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(storedRecord()).toBeNull());
    expect(result.current.step).toBe("dates");
    expect(result.current.guests).not.toContainEqual(FRIEND);
  });

  it("discards a copy naming a lodge the member can no longer book", async () => {
    lodgeOptions.lodges = [{ id: "lodge-a", name: "Lodge A" }];
    saveWizardWork(savedWork({ lodgeId: "lodge-b" }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.familyMembersLoaded).toBe(true));
    expect(result.current.lodgeId).not.toBe("lodge-b");
    expect(result.current.guests).not.toContainEqual(FRIEND);
    expect(result.current.restoredWorkNotice).toBeNull();
    expect(storedRecord()?.lodgeId ?? null).not.toBe("lodge-b");
  });

  it("drops dates that have passed, keeps the party, and lands on the dates step", async () => {
    saveWizardWork(
      savedWork({
        checkIn: "2026-06-20",
        checkOut: "2026-06-22",
        perGuestDatesEnabled: true,
        guests: [SELF, { ...FRIEND, stayStart: "2026-06-20", stayEnd: "2026-06-21" }],
      }),
    );
    const calls = stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.restoredWorkNotice).toBe("datesDropped"));
    expect(result.current.step).toBe("dates");
    expect(result.current.checkIn).toBeNull();
    expect(result.current.checkOut).toBeNull();
    expect(result.current.perGuestDatesEnabled).toBe(false);
    expect(result.current.guests).toEqual([SELF, FRIEND]);
    expect(result.current.lodgeId).toBe("lodge-b");
    expect(calls.some((call) => call.url.includes("/api/availability/check"))).toBe(false);
  });

  it("yields to a ?replaceRequest= visit", async () => {
    navigation.searchParams = new URLSearchParams("replaceRequest=req-1");
    saveWizardWork(savedWork());
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.familyMembersLoaded).toBe(true));
    expect(result.current.step).toBe("dates");
    expect(result.current.checkIn).toBeNull();
    expect(result.current.guests).not.toContainEqual(FRIEND);
    expect(result.current.restoredWorkNotice).toBeNull();
  });

  // #5148: "Join Work Party" opens /book?workParty=<id>, a fresh entry. The
  // kept copy is not brought back over it; a Join that fills nothing in leaves
  // the kept copy as it was.
  it("yields to a ?workParty= visit, and leaves the kept copy for a plain visit", async () => {
    navigation.searchParams = new URLSearchParams("workParty=wp-1");
    saveWizardWork(savedWork());
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.familyMembersLoaded).toBe(true));
    expect(result.current.step).toBe("dates");
    expect(result.current.checkIn).toBeNull();
    expect(result.current.guests).not.toContainEqual(FRIEND);
    expect(result.current.restoredWorkNotice).toBeNull();
    expect(loadWizardWork("member-1")?.checkIn).toBe(CHECK_IN);
  });

  // ALP-1093: the key of a press whose reply was lost still finds its booking.
  it("takes over an unanswered press's key on a ?workParty= visit", async () => {
    navigation.searchParams = new URLSearchParams("workParty=wp-1");
    const attemptKey = madeUpPressKey(1);
    saveWizardWork(savedWork({ attemptKey }));
    stubFetch({
      workPartyJoin: { lodgeId: "lodge-a", checkIn: "2026-09-05", checkOut: "2026-09-08" },
    });
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.checkIn).toBe("2026-09-05"));
    await waitFor(() => expect(storedRecord()).toMatchObject({ checkIn: "2026-09-05", attemptKey }));
  });

  // #5148: a Join visit keeps its OWN work, so the profile detour
  // (PROFILE_FAMILY_GROUP_RETURN_TO_BOOK returns to plain /book) brings back
  // the Join dates and guests rather than an older kept booking.
  it("keeps a filled-in Join visit's work, and a plain visit after the detour restores it", async () => {
    navigation.searchParams = new URLSearchParams("workParty=wp-1");
    saveWizardWork(savedWork());
    stubFetch({
      workPartyJoin: { lodgeId: "lodge-a", checkIn: "2026-09-05", checkOut: "2026-09-08" },
    });
    const join = renderHook(() => useBookingWizard());

    await waitFor(() => expect(join.result.current.checkIn).toBe("2026-09-05"));
    expect(join.result.current.restoredWorkNotice).toBeNull();
    act(() => {
      join.result.current.handleGuestsChange([SELF, FRIEND]);
    });
    await waitFor(() =>
      expect(storedRecord()).toMatchObject({
        lodgeId: "lodge-a",
        checkIn: "2026-09-05",
        checkOut: "2026-09-08",
        guests: [SELF, FRIEND],
      }),
    );
    join.unmount();

    navigation.searchParams = new URLSearchParams();
    const back = renderHook(() => useBookingWizard());
    await waitFor(() => expect(back.result.current.checkIn).toBe("2026-09-05"));
    expect(back.result.current.lodgeId).toBe("lodge-a");
    expect(back.result.current.guests).toContainEqual(FRIEND);
  });

  it("forgets the work when the member chooses to start again", async () => {
    saveWizardWork(savedWork());
    stubFetch();
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, assign });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.restoredWorkNotice).toBe("kept"));

    act(() => {
      result.current.startAgain();
    });

    expect(storedRecord()).toBeNull();
    expect(assign).toHaveBeenCalledWith("/book");
    clearWizardWork();
  });

  it("does not keep the payment method, which is payment state", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch({ internetBanking: true });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.priceQuote).toBeTruthy());
    await waitFor(() => expect(result.current.internetBankingEnabled).toBe(true));

    act(() => {
      result.current.setPaymentMethod("internet_banking");
      result.current.setNotes("after choosing Internet Banking");
    });

    await waitFor(() =>
      expect(storedRecord()).toMatchObject({ notes: "after choosing Internet Banking" }),
    );
    expect(storedRecord()).not.toHaveProperty("paymentMethod");
    expect(result.current.paymentMethod).toBe("internet_banking");
  });

  it("keeps the copy when a guest's own date is cleared", async () => {
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());
    await act(async () => result.current.handleLodgeChange("lodge-b"));
    await act(async () => result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    act(() => {
      // A native date input reads '' once the member clears it.
      result.current.handleGuestsChange([SELF, { ...FRIEND, stayStart: "" }]);
      result.current.setNotes("after clearing a date");
    });

    await waitFor(() =>
      expect(storedRecord()).toMatchObject({ notes: "after clearing a date" }),
    );
    expect(storedRecord()?.guests).toEqual([SELF, FRIEND]);
  });

  it("seeds the member on return when the copy was kept before the seed had run", async () => {
    saveWizardWork(savedWork({ guests: [], selfSeedSettled: false }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.step).toBe("guests"));
    await waitFor(() => expect(result.current.guests).toEqual([SELF]));
  });

  it("records that the seed has run, so a later empty party stays the member's choice", async () => {
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());
    await act(async () => result.current.handleLodgeChange("lodge-b"));
    await waitFor(() => expect(result.current.guests).toEqual([SELF]));
    act(() => result.current.handleGuestsChange([]));

    await waitFor(() => expect(storedRecord()).toMatchObject({ guests: [] }));
    expect(storedRecord()).toMatchObject({ selfSeedSettled: true });
  });

  it("sends a blocked member back to the dates step, with the party kept", async () => {
    saveWizardWork(savedWork({ step: "guests" }));
    const calls = stubFetch({ subscriptionStatus: "UNPAID" });
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.bookingBlockedBySubscription).toBe(true));
    // The step it was on its way back to is given up, so the dates step is what is kept.
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "dates", checkIn: CHECK_IN }));
    expect(result.current.step).toBe("dates");
    expect(result.current.guests).toEqual([SELF, FRIEND]);
    // Its dates step shows no calendar, so nothing may tell them to choose the dates again (ALP-1186).
    expect(calls.filter((call) => call.url.includes("/check?"))).toEqual([]);
    expect(result.current.error).toBe("");
  });

  it("keeps the step the member had reached while a slow restore is still checking the dates", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch({ availabilityDelayMs: 700 });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.restoredWorkNotice).toBe("kept"));

    // Past the save debounce, with the date check still in flight.
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(result.current.step).toBe("dates");
    expect(storedRecord()).toMatchObject({ step: "review" });

    await waitFor(() => expect(result.current.step).toBe("review"), { timeout: 5000 });
    expect(storedRecord()).toMatchObject({ step: "review" });
  });

  it("keeps the dates step once a restore could not get back to the step it had", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch({ policyValid: false });
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.error).toBe("Choose different dates"));
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "dates" }));
    expect(result.current.step).toBe("dates");
  });

  it("tells the member the dates went when the date check refuses them on return", async () => {
    saveWizardWork(savedWork());
    stubFetch({ policyValid: false });
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.error).toBe("Choose different dates"));
    expect(result.current.restoredWorkNotice).toBe("datesDropped");
  });

  it("stops saying the dates went once the member has chosen new ones", async () => {
    saveWizardWork(savedWork({ checkIn: "2026-06-20", checkOut: "2026-06-22" }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.restoredWorkNotice).toBe("datesDropped"));

    await act(async () => result.current.handleDateSelect(CHECK_IN, CHECK_OUT));

    expect(result.current.restoredWorkNotice).toBeNull();
  });

  it("forgets a room request the lodge no longer offers", async () => {
    saveWizardWork(savedWork({ requestedRoomId: "room-9" }));
    stubFetch({ rooms: [{ id: "room-1", name: "Room 1", bedCount: 4 }] });
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.roomOptions).toHaveLength(1));
    await waitFor(() => expect(result.current.requestedRoomId).toBeNull());
  });

  it("forgets a room request once the club has switched room requests off", async () => {
    saveWizardWork(savedWork({ requestedRoomId: "room-1" }));
    stubFetch({ rooms: null });
    const { result } = renderHook(() => useBookingWizard());

    await waitFor(() => expect(result.current.step).toBe("guests"));
    await waitFor(() => expect(result.current.requestedRoomId).toBeNull());
  });

  it("forgets the work once an exception request is sent", async () => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch();
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.priceQuote).toBeTruthy());

    await act(async () => {
      await result.current.submitExceptionRequest({
        memberMessage: "Please review",
        supersedeRequestId: null,
      });
    });

    expect(storedRecord()).toBeNull();
  });

  // The request may be recorded or not, so the member is told to look for it
  // and may still have to send it again (#5347).
  it.each([
    ["is refused", () => jsonResponse({ error: "Forbidden" }, false)],
    ["meets a server fault", () => ({ ok: false, status: 500, json: async () => ({}) }) as unknown as Response],
    ["gets an unreadable body", () => ({ ok: true, status: 200, json: async () => { throw new Error("not json"); } }) as unknown as Response],
    ["gets no answer", () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("keeps the work when an exception request %s", async (_name, exceptionReply) => {
    saveWizardWork(savedWork({ step: "review" }));
    stubFetch({ exceptionReply });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.priceQuote).toBeTruthy());

    await act(async () => {
      await result.current
        .submitExceptionRequest({ memberMessage: "Please review", supersedeRequestId: null })
        .catch(() => {});
    });

    expect(storedRecord()).toMatchObject({ lodgeId: "lodge-b", guests: [SELF, FRIEND] });
  });

  // A reply the browser cannot verify leaves the member in the wizard to try
  // again (#5035, #5036), so what they typed must still be there to try with.
  describe.each([
    ["an unreadable body", () => ({ ok: true, status: 200, json: async () => { throw new Error("not json"); } }) as unknown as Response],
    ["a 200 with no booking id", () => jsonResponse({ status: "PENDING" })],
  ])("when the server answers with %s", (_name, reply) => {
    it.each([
      ["confirm", "handleSubmit"],
      ["waitlist", "handleJoinWaitlist"],
      ["draft", "handleSaveAsDraft"],
    ] as const)("keeps the work on the %s path", async (_path, handler) => {
      saveWizardWork(savedWork({ step: "review" }));
      stubFetch({ bookingsReply: reply() });
      const { result } = renderHook(() => useBookingWizard());
      await waitFor(() => expect(result.current.priceQuote).toBeTruthy());

      await act(async () => {
        await result.current[handler]();
      });

      expect(navigation.push).not.toHaveBeenCalled();
      expect(storedRecord()).toMatchObject({ lodgeId: "lodge-b", guests: [SELF, FRIEND] });
    });
  });
});

/**
 * ALP-1163: work kept at the review is priced again by itself once the family
 * list loads. The guests step is live meanwhile, so the member can get there first.
 */
describe("kept work that had reached the review, when the member presses Continue first (ALP-1163)", () => {
  const settle = () => {
    let done!: () => void;
    const until = new Promise<void>((resolve) => (done = resolve));
    return { until, done: () => act(async () => done()) };
  };
  const pricesAsked = (calls: ReturnType<typeof stubFetch>) =>
    calls.filter(({ url }) => url.includes("/api/bookings/quote")).length;
  const refusedPrice = (body: object = { error: "Sam cannot be priced." }) => () => jsonResponse(body, false);

  async function restoreWithoutFamily(options: Parameters<typeof stubFetch>[0] = {}) {
    saveWizardWork(savedWork({ step: "review" }));
    const family = settle();
    const calls = stubFetch({ ...options, familyAnswers: family.until });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.step).toBe("guests"));
    return { result, calls, family };
  }

  it("leaves them on the guests step after Back, and prices nothing by itself", async () => {
    const { result, calls, family } = await restoreWithoutFamily();
    await act(async () => result.current.handleGuestsDone());
    expect(result.current.step).toBe("review");
    act(() => result.current.setStep("guests"));
    await family.done();
    expect(result.current.familyMembersLoaded).toBe(true);
    expect(result.current.step).toBe("guests");
    expect(pricesAsked(calls)).toBe(1);
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "guests" }));
  });

  it("asks for no price beside the removal of the member from another booking", async () => {
    const conflict = {
      memberId: "member-1",
      memberName: "Jo Member",
      bookingId: "booking-9",
      guestId: "guest-9",
      conflictingNights: [CHECK_IN],
      isOwnBooking: true,
      canOpenBooking: true,
      canSelfRemove: true,
      isSelfGuest: true,
    };
    const alreadyBooked = refusedPrice({ error: "Already booked.", code: "BOOKING_MEMBER_NIGHT_CONFLICT", conflicts: [conflict] });
    const removal = settle();
    // The other booking still holds the member until the removal is answered.
    const { result, calls, family } = await restoreWithoutFamily({ quoteReplies: [alreadyBooked], removalAnswers: removal.until });
    await act(async () => result.current.handleGuestsDone());
    expect(result.current.memberNightConflicts).toHaveLength(1);
    act(() => void result.current.handleRemoveConflictGuest(conflict));
    await family.done();
    expect(pricesAsked(calls)).toBe(1);

    await removal.done();
    expect(pricesAsked(calls)).toBe(2);
    expect(result.current.memberNightConflicts).toEqual([]);
    expect(result.current.step).toBe("review");
  });

  it("keeps the guests step when their price is refused, not the review they never got back to", async () => {
    const { result, calls, family } = await restoreWithoutFamily({ quoteReplies: [refusedPrice()] });
    await act(async () => result.current.handleGuestsDone());
    expect(result.current.error).toBe("Sam cannot be priced.");
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "guests" }));
    await family.done();
    expect(pricesAsked(calls)).toBe(1);
    expect(result.current.error).toBe("Sam cannot be priced.");
  });

  it("keeps the dates step when they go back to it before the family list loads", async () => {
    const { result, calls, family } = await restoreWithoutFamily();
    act(() => result.current.setStep("dates"));
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "dates" }));
    await family.done();
    expect(result.current.step).toBe("dates");
    expect(pricesAsked(calls)).toBe(0);
  });

  it("stays on guests if the member edits the restored party before the family list loads", async () => {
    const { result, calls, family } = await restoreWithoutFamily();
    act(() => result.current.handleGuestsChange(result.current.guests.map(guest => ({ ...guest, firstName: "Robin" }))));
    await family.done();
    expect(result.current.step).toBe("guests");
    expect(pricesAsked(calls)).toBe(0);
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "guests" }));
  });

  it("still goes back to the review by itself when they press nothing", async () => {
    const { result, calls, family } = await restoreWithoutFamily();
    expect(pricesAsked(calls)).toBe(0);
    await family.done();
    await waitFor(() => expect(result.current.step).toBe("review"));
    expect(pricesAsked(calls)).toBe(1);
  });
});

/**
 * ALP-1234: the check that runs on return can fail while the dates are still
 * good. The way on is to choose the same dates again, and that is not a new stay.
 */
describe("choosing the same dates again after the check on return failed (ALP-1234)", () => {
  const PER_GUEST_DATES = savedWork({
    step: "review",
    perGuestDatesEnabled: true,
    guests: [
      { ...SELF, stayStart: CHECK_IN, stayEnd: CHECK_OUT },
      { ...FRIEND, stayStart: CHECK_IN, stayEnd: "2026-08-02" },
    ],
    useCredit: true,
    requestedRoomId: "room-1",
    attendingWorkParty: true,
    selectedWorkPartyEventId: "event-1",
  });
  const CHOSEN_NIGHTS = savedWork({
    multiDateRangesEnabled: true,
    guests: [SELF, { ...FRIEND, nights: [CHECK_IN] }],
  });
  const dropped = () => {
    throw new TypeError("Failed to fetch");
  };
  const overLimit = () =>
    Response.json({ error: "Too many requests. Please try again later." }, { status: 429 });

  type Failure = [string, NonNullable<Parameters<typeof stubFetch>[0]>, string];
  const FAILURES: Failure[] = [
    ["a dropped beds check", { availabilityReplies: [dropped] }, stayNotChecked("beds")],
    ["a rate-limited beds check", { availabilityReplies: [overLimit] }, stayNotChecked("beds", 429)],
    ["a dropped rules check", { policyReplies: [dropped] }, stayNotChecked("rules")],
    ["a rate-limited rules check", { policyReplies: [overLimit] }, stayNotChecked("rules", 429)],
  ];

  /** Kept work whose check on return failed: on the dates, told why, nothing lost. */
  async function returnedWithFailedCheck(work: SavedWizardWork, [, answers, says]: Failure) {
    saveWizardWork(work);
    const calls = stubFetch({ rooms: [{ id: "room-1", name: "Room 1", bedCount: 4 }], ...answers });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.error).toBe(says));
    expect(result.current).toMatchObject({
      step: "dates",
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: work.guests,
      restoredWorkNotice: "kept",
    });
    return { result, calls };
  }

  const kept = ({ guests, perGuestDatesEnabled, multiDateRangesEnabled, useCredit, notes, requestedRoomId, attendingWorkParty, selectedWorkPartyEventId }: SavedWizardWork) =>
    ({ guests, perGuestDatesEnabled, multiDateRangesEnabled, useCredit, notes, requestedRoomId, attendingWorkParty, selectedWorkPartyEventId });

  it.each(FAILURES)("keeps each guest's own dates and the rest after %s", async (...failure) => {
    const { result } = await returnedWithFailedCheck(PER_GUEST_DATES, failure);
    await act(async () => result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    expect(result.current).toMatchObject({ step: "guests", error: "", ...kept(PER_GUEST_DATES) });
  });

  it.each(FAILURES)("keeps each guest's chosen nights after %s", async (...failure) => {
    const { result } = await returnedWithFailedCheck(CHOSEN_NIGHTS, failure);
    await act(async () => result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    expect(result.current).toMatchObject({ step: "guests", error: "", ...kept(CHOSEN_NIGHTS) });
  });

  it.each(FAILURES)("still clears each guest's own dates for different dates after %s", async (...failure) => {
    const { result } = await returnedWithFailedCheck(PER_GUEST_DATES, failure);
    await act(async () => result.current.handleDateSelect("2026-08-01", "2026-08-04"));
    expect(result.current).toMatchObject({ step: "guests", perGuestDatesEnabled: false, useCredit: false });
    expect(result.current.guests).toEqual([SELF, FRIEND]);
  });

  it("keeps them when the check fails again, and across a reload that stays on the dates", async () => {
    const failure: Failure = [
      "two dropped checks",
      { availabilityReplies: [dropped, dropped] },
      stayNotChecked("beds"),
    ];
    const { result } = await returnedWithFailedCheck(PER_GUEST_DATES, failure);
    await act(async () => result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    expect(result.current).toMatchObject({ step: "dates", error: stayNotChecked("beds"), guests: PER_GUEST_DATES.guests });
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "dates", guests: PER_GUEST_DATES.guests }));
    cleanup();

    const { result: reloaded } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(reloaded.current.subscriptionStatus).not.toBeNull());
    await waitFor(() => expect(reloaded.current.checkIn).toBe(CHECK_IN));
    await act(async () => reloaded.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    expect(reloaded.current).toMatchObject({ step: "guests", ...kept(PER_GUEST_DATES) });
  });

  it("does not check the dates again by itself", async () => {
    const { calls } = await returnedWithFailedCheck(PER_GUEST_DATES, FAILURES[1]!);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls.filter((call) => call.url.includes("/api/availability/check"))).toHaveLength(1);
  });

  it("leaves the dates up, as any pick does, when the rules turn out not to be met", async () => {
    const { result } = await returnedWithFailedCheck(PER_GUEST_DATES, [
      "a dropped rules check",
      { policyReplies: [dropped], policyValid: false },
      stayNotChecked("rules"),
    ]);
    await act(async () => result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    expect(result.current).toMatchObject({
      step: "dates",
      error: "Choose different dates",
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      restoredWorkNotice: "kept",
    });
  });

  it("does not put the kept dates back over ones chosen before the check on return began", async () => {
    let answerSubscription = () => {};
    saveWizardWork(savedWork({ step: "review" }));
    const calls = stubFetch({
      subscriptionAnswers: new Promise<void>((resolve) => {
        answerSubscription = resolve;
      }),
    });
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.checkIn).toBe(CHECK_IN));
    await act(async () => result.current.handleDateSelect("2026-09-05", "2026-09-07"));
    expect(result.current.step).toBe("guests");

    await act(async () => answerSubscription());
    await waitFor(() => expect(result.current.subscriptionStatus).not.toBeNull());
    expect(result.current).toMatchObject({ step: "guests", checkIn: "2026-09-05", checkOut: "2026-09-07" });
    expect(calls.some((call) => call.url.includes("/api/availability/check") && call.url.includes(CHECK_IN))).toBe(false);
    // Nor is the kept review step saved over the step the member is really on.
    await waitFor(() => expect(storedRecord()).toMatchObject({ step: "guests", checkIn: "2026-09-05" }));
  });
});

/**
 * ALP-1244: a create widens the stay to cover any guest night outside it, so
 * nights chosen for replaced dates would be booked, priced and given beds.
 */
describe("choosing different dates after choosing each guest's nights (ALP-1244)", () => {
  it("prices and books the new dates alone, with every guest on every night", async () => {
    const calls = stubFetch();
    const lastAsked = (path: string) =>
      calls.filter((call) => call.url.endsWith(path)).at(-1)?.body as {
        checkIn: string;
        checkOut: string;
        guests: Array<{ nights?: string[] }>;
      };
    const { result } = renderHook(() => useBookingWizard());
    await waitFor(() => expect(result.current.familyMembersLoaded).toBe(true));
    await act(async () => result.current.handleLodgeChange("lodge-b"));
    await act(async () => result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    act(() => result.current.handleMultiDateRangesEnabledChange(true));
    act(() => result.current.handleGuestsChange([SELF, { ...FRIEND, nights: [CHECK_IN] }]));
    await act(async () => result.current.handleGuestsDone());
    expect(lastAsked("/api/bookings/quote").guests.map((g) => g.nights)).toEqual([undefined, [CHECK_IN]]);

    // Sam's one chosen night is not in the new stay.
    act(() => result.current.setStep("dates"));
    await act(async () => result.current.handleDateSelect("2026-08-02", "2026-08-05"));
    await act(async () => result.current.handleGuestsDone());
    await act(async () => result.current.handleSubmit());
    for (const path of ["/api/bookings/quote", "/api/bookings"]) {
      const asked = lastAsked(path);
      expect(asked).toMatchObject({ checkIn: "2026-08-02", checkOut: "2026-08-05" });
      // No nights named is every night of the stay.
      expect(asked.guests.map((g) => g.nights)).toEqual([undefined, undefined]);
    }
    // The nights grid stays open for the new dates.
    expect(result.current.multiDateRangesEnabled).toBe(true);
  });
});

/**
 * ALP-1247: the lodge list alone opens the calendar, and kept work waits for the
 * member too. Dates chosen in between were replaced by the kept ones.
 */
describe("kept work waiting for the sign-in check (ALP-1247)", () => {
  const NEW_DATES = ["2026-09-05", "2026-09-07"] as const;
  const PRESS_KEY = madeUpPressKey(1);

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: frozenTestNow() });
    signIn.current = signIn.unanswered;
  });
  afterEach(() => vi.useRealTimers());

  const pass = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));

  async function openWizard() {
    const view = renderHook(() => useBookingWizard());
    await pass(0);
    return {
      result: view.result,
      signInAnswers: async (answer: typeof signIn.current) => {
        signIn.current = answer;
        view.rerender();
        await pass(0);
      },
    };
  }

  /** What the page lets a member do: it offers no lodge or dates while work is being brought back. */
  async function chooseNewDates(result: { current: ReturnType<typeof useBookingWizard> }) {
    expect(result.current.bringingBackWork).toBe(false);
    await act(async () => result.current.handleLodgeChange("lodge-a"));
    await act(async () => result.current.handleDateSelect(...NEW_DATES));
    expect(result.current).toMatchObject({ step: "guests", lodgeId: "lodge-a", checkIn: NEW_DATES[0] });
  }

  it("holds the dates back until a late answer brings the kept work back whole", async () => {
    saveWizardWork(savedWork());
    stubFetch();
    const { result, signInAnswers } = await openWizard();
    await pass(MEMBER_WAIT_LIMIT_MS - 1);
    expect(result.current).toMatchObject({ bringingBackWork: true, checkIn: null, restoredWorkNotice: null });

    await signInAnswers(signIn.answered);
    expect(result.current).toMatchObject({
      bringingBackWork: false,
      lodgeId: "lodge-b",
      checkIn: CHECK_IN,
      checkOut: CHECK_OUT,
      guests: [SELF, FRIEND],
      notes: "Arriving after dark",
      restoredWorkNotice: "kept",
    });
    // The limit has nothing left to end.
    await pass(MEMBER_WAIT_LIMIT_MS);
    expect(result.current).toMatchObject({ step: "guests", checkIn: CHECK_IN, restoredWorkNotice: "kept" });
  });

  it.each([
    ["fails", 0, signIn.failed],
    ["never answers", MEMBER_WAIT_LIMIT_MS, signIn.unanswered],
  ])("opens the dates, says so and leaves the kept copy when the check %s", async (_name, ms, answer) => {
    saveWizardWork(savedWork());
    const kept = storedRecord();
    stubFetch();
    const { result, signInAnswers } = await openWizard();
    expect(result.current.bringingBackWork).toBe(true);
    await signInAnswers(answer);
    await pass(ms);
    expect(result.current).toMatchObject({ bringingBackWork: false, checkIn: null, restoredWorkNotice: "notBroughtBack" });

    await chooseNewDates(result);
    expect(result.current.restoredWorkNotice).toBeNull();
    await pass(1_000);
    expect(storedRecord()).toEqual(kept);
  });

  it("never puts the kept work over dates chosen after giving up, and keeps the new ones from then on", async () => {
    saveWizardWork(savedWork({ attemptKey: PRESS_KEY }));
    const kept = storedRecord();
    stubFetch();
    const { result, signInAnswers } = await openWizard();
    await signInAnswers(signIn.failed);
    // Answered at last, before anything is chosen: the copy is still not touched.
    await signInAnswers(signIn.answered);
    await pass(1_000);
    expect(result.current).toMatchObject({ checkIn: null, restoredWorkNotice: "notBroughtBack" });
    expect(storedRecord()).toEqual(kept);

    await chooseNewDates(result);
    await pass(1_000);
    // The press the server never answered for is still repeated with its own key (INV-PAY-182).
    expect(storedRecord()).toMatchObject({ lodgeId: "lodge-a", checkIn: NEW_DATES[0], attemptKey: PRESS_KEY });
    // The copy the notice was about is gone, so it does not come back with the dates.
    await act(async () => result.current.handleLodgeChange("lodge-b"));
    expect(result.current).toMatchObject({ checkIn: null, restoredWorkNotice: null });
  });

  it("does not put it over them either when the answer comes after they are chosen", async () => {
    saveWizardWork(savedWork());
    stubFetch();
    const { result, signInAnswers } = await openWizard();
    await pass(MEMBER_WAIT_LIMIT_MS);
    await chooseNewDates(result);
    await signInAnswers(signIn.answered);
    await pass(1_000);
    expect(result.current).toMatchObject({ step: "guests", lodgeId: "lodge-a", checkIn: NEW_DATES[0] });
    expect(storedRecord()).toMatchObject({ lodgeId: "lodge-a", checkIn: NEW_DATES[0] });
  });

  it("keeps the key of a press made before a late answer, not the kept copy's", async () => {
    saveWizardWork(savedWork({ attemptKey: PRESS_KEY }));
    const calls = stubFetch({ bookingsReply: new Response("", { status: 502 }) });
    const { result, signInAnswers } = await openWizard();
    await signInAnswers(signIn.failed);
    await chooseNewDates(result);
    await act(async () => result.current.handleGuestsChange([SELF]));
    await act(async () => result.current.handleGuestsDone());
    await act(async () => result.current.handleSubmit());
    const press = calls.find((call) => call.url.endsWith("/api/bookings"))?.body as { attempt: { key: string } };
    expect(press.attempt.key).not.toBe(PRESS_KEY);

    await signInAnswers(signIn.answered);
    await pass(1_000);
    expect(storedRecord()).toMatchObject({ checkIn: NEW_DATES[0], attemptKey: press.attempt.key });
  });

  it("forgets the notice and the copy when they turn out to be another member's", async () => {
    saveWizardWork(savedWork({ memberId: "member-2" }));
    stubFetch();
    const { result, signInAnswers } = await openWizard();
    await signInAnswers(signIn.failed);
    expect(result.current.restoredWorkNotice).toBe("notBroughtBack");
    await signInAnswers(signIn.answered);
    expect(result.current.restoredWorkNotice).toBeNull();
    expect(storedRecord()).toBeNull();
  });

  it("says nothing about a copy that holds no more than a fresh visit", async () => {
    saveWizardWork(savedWork({ checkIn: null, checkOut: null, step: "dates", guests: [SELF], notes: "" }));
    stubFetch();
    const { result, signInAnswers } = await openWizard();
    await signInAnswers(signIn.failed);
    expect(result.current).toMatchObject({ bringingBackWork: false, restoredWorkNotice: null });
  });

  it("does say so when only notes would be lost", async () => {
    saveWizardWork(savedWork({ checkIn: null, checkOut: null, step: "dates", guests: [SELF] }));
    stubFetch();
    const { result, signInAnswers } = await openWizard();
    await signInAnswers(signIn.failed);
    expect(result.current.restoredWorkNotice).toBe("notBroughtBack");
  });

  it.each([
    ["with no kept work", () => {}],
    ["replacing a request", () => {
      saveWizardWork(savedWork());
      navigation.searchParams = new URLSearchParams("replaceRequest=req-1");
    }],
    ["joining a work party", () => {
      saveWizardWork(savedWork());
      navigation.searchParams = new URLSearchParams("workParty=wp-1");
    }],
  ])("waits for nothing on a visit %s", async (_name, arrange) => {
    arrange();
    stubFetch();
    const { result } = await openWizard();
    expect(result.current).toMatchObject({ bringingBackWork: false, restoredWorkNotice: null });
    await chooseNewDates(result);
  });

  it.each(["replaceRequest=req-1", "workParty=wp-1"])(
    "stops waiting when the open page becomes a ?%s visit",
    async (query) => {
      saveWizardWork(savedWork());
      stubFetch();
      const { result, signInAnswers } = await openWizard();
      expect(result.current.bringingBackWork).toBe(true);
      navigation.searchParams = new URLSearchParams(query);
      await signInAnswers(signIn.answered);
      expect(result.current).toMatchObject({ bringingBackWork: false, checkIn: null, restoredWorkNotice: null });
    },
  );
});
