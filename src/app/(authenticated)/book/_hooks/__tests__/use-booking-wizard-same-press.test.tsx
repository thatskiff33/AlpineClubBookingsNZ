// @vitest-environment jsdom

/**
 * ALP-1093 (`INV-PAY-181`): the wizard sends one key with every create, waitlist
 * and draft press until the server has answered for it, so a press after a lost
 * reply finds the first booking. The server half is
 * `booking-create-same-press.realdb.test.ts`.
 */
import { act, renderHook, waitFor } from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BOOKING_ATTEMPT_DIFFERENT_CODE,
  BOOKING_ATTEMPT_ENDED_CODE,
  BOOKING_CREATE_CONTENDED_CODE,
  differentAttemptMessage,
  endedAttemptMessage,
} from "@/lib/booking-create-attempt";
import { unconfirmedServerWriteMessage, unverifiedWriteMessage } from "@/lib/unverified-write-copy";

const routerMocks = vi.hoisted(() => ({ push: vi.fn(), replace: vi.fn() }));
vi.mock("next/navigation", () => ({
  useRouter: () => routerMocks,
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "member-1", role: "MEMBER", accessRoles: [] } } }),
}));
vi.mock("@/lib/access-roles", () => ({ hasAdminAccess: () => false, hasAccessRole: () => true }));
vi.mock("@/components/club-identity-provider", () => ({ useClubIdentity: () => ({ lodgeCapacity: 20 }) }));
const lodgeOptions = vi.hoisted(() => ({
  lodges: [
    { id: "lodge-a", name: "Lodge A" },
    { id: "lodge-b", name: "Lodge B" },
  ],
}));
vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({ lodges: lodgeOptions.lodges, loading: false }),
}));
const toastInfo = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { info: toastInfo } }));

import { useBookingWizard } from "@/app/(authenticated)/book/_hooks/use-booking-wizard";

const CHECK_MY_BOOKINGS = "Open My Bookings to check before trying again.";
const LOST = unverifiedWriteMessage("your booking was created", CHECK_MY_BOOKINGS);
const UNCONFIRMED = unconfirmedServerWriteMessage("your booking was created", CHECK_MY_BOOKINGS);
const BUSY = "The booking system is busy right now. Nothing was saved, so please try again in a moment.";
const CHECK_IN = "2026-08-01";
const CHECK_OUT = "2026-08-03";
const VISITOR = { firstName: "Robin", lastName: "Visitor", ageTier: "ADULT" as const, isMember: false };

const reply = (body: unknown, status = 200) => () =>
  ({ ok: status < 400, status, json: async () => body }) as Response;
const lost = (): Response => {
  throw new TypeError("Failed to fetch");
};
const busy = reply({ error: BUSY, code: BOOKING_CREATE_CONTENDED_CODE }, 503);
const saved = reply({ id: "booking-1", status: "PENDING" }, 201);
const different = reply(
  { error: differentAttemptMessage("PENDING", "1 Aug 2026 to 3 Aug 2026"), code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-1" },
  409,
);

interface Press {
  attempt: { key: string; quotedPriceCents: number; useCredit: boolean };
}

/** Answers the presses in turn, and records what each one sent. */
function stubFetch(answers: Array<() => Response | Promise<Response>>, options: { groupBookings?: boolean; creditCents?: number } = {}) {
  const presses: Press[] = [];
  const groups: unknown[] = [];
  const quote = { totalPriceCents: 24_000 };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/api/bookings") && init?.method === "POST") {
        presses.push(JSON.parse(String(init.body)) as Press);
        return (answers.shift() ?? saved)();
      }
      if (u.includes("/api/group-bookings")) {
        groups.push(JSON.parse(String(init?.body)));
        return reply({ id: "group-1" }, 201)();
      }
      if (u.includes("/api/members/family")) return reply({ familyMembers: [] })();
      if (u.includes("/api/payments/options")) {
        return reply({
          methods: { stripe: { enabled: true, default: true }, internetBanking: { enabled: true } },
          groupBookingsEnabled: options.groupBookings ?? false,
        })();
      }
      if (u.includes("/api/member/subscription-status")) {
        return reply({ status: "PAID", seasonDisplay: "2026", invoiceUrl: null, invoiceNumber: null })();
      }
      if (u.includes("/api/booking-messages")) return reply({ messages: {} })();
      if (u.includes("/api/bookings/rooms")) return reply({ enabled: false, rooms: [] })();
      if (u.includes("/api/availability/check")) return reply({ lodgeCapacity: 20, nightDetails: [] })();
      if (u.includes("/api/booking-policies/check")) return reply({ valid: true })();
      if (u.includes("/api/bookings/quote")) {
        return reply({ ...quote, availableCreditCents: options.creditCents ?? 0, guests: [] })();
      }
      if (u.includes("/api/promo-codes/available")) return reply([])();
      if (u.includes("/api/work-parties/active")) return reply({ events: [] })();
      return reply({}, 404)();
    }),
  );
  return { presses, groups, quote };
}

type Wizard = { result: { current: ReturnType<typeof useBookingWizard> } };

async function reachReview({ result }: Wizard, guests = [VISITOR]) {
  act(() => result.current.handleGuestsChange(guests));
  await act(async () => result.current.handleGuestsDone());
  await waitFor(() => expect(result.current.step).toBe("review"));
}

async function wizardAtReview() {
  const hook = renderHook(() => useBookingWizard());
  await act(async () => hook.result.current.handleLodgeChange("lodge-a"));
  await act(async () => hook.result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
  await reachReview(hook);
  return hook;
}

type Handler = "handleSubmit" | "handleJoinWaitlist" | "handleSaveAsDraft";
const press = ({ result }: Wizard, handler: Handler = "handleSubmit") =>
  act(async () => {
    await result.current[handler]();
  });
const keysOf = (presses: Press[]) => presses.map((sent) => sent.attempt.key);
const storedKey = () =>
  (JSON.parse(window.sessionStorage.getItem("booking-wizard-work") ?? "null") as { attemptKey: string | null } | null)
    ?.attemptKey;

beforeEach(() => {
  window.sessionStorage.clear();
  vi.stubGlobal("scrollTo", vi.fn());
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("the wizard's key", () => {
  it("goes with the price and credit choice on the page, and is saved before the request leaves", async () => {
    let storedAtPress: string | null | undefined;
    const { presses } = stubFetch([
      () => {
        storedAtPress = storedKey();
        return lost();
      },
    ]);
    const wizard = await wizardAtReview();
    await press(wizard);

    expect(presses[0].attempt).toEqual({
      key: expect.stringMatching(/^[0-9a-f-]{36}$/),
      quotedPriceCents: 24_000,
      useCredit: false,
    });
    expect(storedAtPress).toBe(presses[0].attempt.key);
  });

  it.each<[string, () => Response]>([
    ["a lost reply", lost],
    ["a gateway page", reply(null, 502)],
    ["a server fault", reply({ error: "Failed to create booking" }, 500)],
    ["the busy 503", busy],
    ["too many requests", reply({ error: "Too many requests" }, 429)],
    ["a full lodge", reply({ code: "CAPACITY_EXCEEDED", canWaitlist: true, fullNights: [CHECK_IN] }, 409)],
    ["any other refusal", reply({ error: "Not this weekend." }, 400)],
  ])("survives %s", async (_name, answer) => {
    const { presses } = stubFetch([answer, saved]);
    const wizard = await wizardAtReview();
    await press(wizard);
    await press(wizard);
    expect(new Set(keysOf(presses)).size).toBe(1);
    expect(presses).toHaveLength(2);
  });

  it("survives another party, other dates, another lodge, another price and another button", async () => {
    const { presses, quote } = stubFetch([lost, lost, lost, lost, lost, lost, lost]);
    const wizard = await wizardAtReview();
    await press(wizard);

    act(() => wizard.result.current.setStep("guests"));
    await reachReview(wizard, [VISITOR, { ...VISITOR, firstName: "Sam" }]);
    await press(wizard);

    await act(async () => wizard.result.current.handleDateSelect("2026-08-08", "2026-08-10"));
    await reachReview(wizard);
    await press(wizard);

    await act(async () => wizard.result.current.handleLodgeChange("lodge-b"));
    await act(async () => wizard.result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
    quote.totalPriceCents = 20_000;
    await reachReview(wizard);
    await press(wizard);

    await press(wizard, "handleJoinWaitlist");
    await press(wizard, "handleSaveAsDraft");

    expect(presses).toHaveLength(6);
    expect(new Set(keysOf(presses)).size).toBe(1);
    expect(presses.map((sent) => sent.attempt.quotedPriceCents)).toEqual([24_000, 24_000, 24_000, 20_000, 20_000, 20_000]);
  });

  it("survives a reload: the restored page presses with it", async () => {
    const { presses } = stubFetch([lost, saved]);
    const first = await wizardAtReview();
    await press(first);
    first.unmount();

    const reloaded = renderHook(() => useBookingWizard());
    await waitFor(() => expect(reloaded.result.current.step).toBe("review"));
    await press(reloaded);

    expect(presses).toHaveLength(2);
    expect(presses[1].attempt.key).toBe(presses[0].attempt.key);
    expect(storedKey()).toBeUndefined();
  });

  it.each<[string, () => Response]>([
    ["refusal", different],
    ["booking waiting for its card", reply({ id: "booking-1", status: "PAYMENT_PENDING" }, 201)],
  ])("survives a %s that lands after the member has left: they never saw it", async (_name, answer) => {
    let land!: (reply: Response) => void;
    const late = new Promise<Response>((resolve) => (land = resolve));
    const { presses } = stubFetch([() => late, different]);
    const first = await wizardAtReview();
    act(() => void first.result.current.handleSubmit());
    await waitFor(() => expect(presses).toHaveLength(1));
    first.unmount();
    await act(async () => land(answer()));
    expect(storedKey()).toBe(presses[0].attempt.key);

    const returned = renderHook(() => useBookingWizard());
    await waitFor(() => expect(returned.result.current.step).toBe("review"));
    await press(returned);
    expect(presses[1].attempt.key).toBe(presses[0].attempt.key);
    expect(returned.result.current.earlierBookingId).toBe("booking-1");
  });

  it("survives the lodge going: the rest of the kept work is dropped, the key is not", async () => {
    const { presses } = stubFetch([lost, different]);
    const first = await wizardAtReview();
    await press(first);
    first.unmount();

    const both = lodgeOptions.lodges;
    lodgeOptions.lodges = [{ id: "lodge-b", name: "Lodge B" }, { id: "lodge-c", name: "Lodge C" }];
    try {
      // A second reload, before anything new is saved.
      renderHook(() => useBookingWizard()).unmount();
      const returned = renderHook(() => useBookingWizard());
      await act(async () => returned.result.current.handleLodgeChange("lodge-b"));
      await act(async () => returned.result.current.handleDateSelect(CHECK_IN, CHECK_OUT));
      await reachReview(returned);
      await press(returned);
    } finally {
      lodgeOptions.lodges = both;
    }
    expect(presses[1].attempt.key).toBe(presses[0].attempt.key);
  });

  it.each<[string, () => Response]>([
    ["asked for something else", different],
    [
      "has since ended",
      reply({ error: endedAttemptMessage("cancelled"), code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: "booking-1" }, 409),
    ],
  ])("is finished when the earlier press %s: the next press makes a new booking", async (_name, answer) => {
    const { presses } = stubFetch([lost, answer, saved]);
    const wizard = await wizardAtReview();
    await press(wizard);
    await press(wizard);
    expect(storedKey()).toBeNull();
    expect(wizard.result.current.earlierBookingId).toBe("booking-1");
    await press(wizard);

    expect(wizard.result.current.earlierBookingId).toBeNull();
    const [first, second, third] = keysOf(presses);
    expect(second).toBe(first);
    expect(third).not.toBe(first);
  });
});

describe("a busy 503 after an unanswered press", () => {
  it("says nothing was saved while every press has had a plain answer, and never again once a reply is missing", async () => {
    const refused = reply({ error: "Not on those dates." }, 409);
    stubFetch([busy, busy, refused, busy, lost, refused, busy]);
    const wizard = await wizardAtReview();
    for (const told of [BUSY, BUSY, "Not on those dates.", BUSY, LOST, "Not on those dates.", UNCONFIRMED]) {
      await press(wizard);
      expect(wizard.result.current.error).toBe(told);
    }
  });

  it("leaves another worded 503 alone: it never says nothing was saved", async () => {
    const XERO = "We could not check the Xero lock date. Please try again.";
    stubFetch([lost, reply({ error: XERO, code: "XERO_LOCK_DATE_CHECK_FAILED" }, 503)]);
    const wizard = await wizardAtReview();
    await press(wizard);
    await press(wizard);
    expect(wizard.result.current.error).toBe(XERO);
  });

  it("is not trusted after a reload either: the reload may be what lost the reply", async () => {
    stubFetch([lost, busy]);
    const first = await wizardAtReview();
    await press(first);
    first.unmount();
    const reloaded = renderHook(() => useBookingWizard());
    await waitFor(() => expect(reloaded.result.current.step).toBe("review"));
    await press(reloaded);
    expect(reloaded.result.current.error).toBe(UNCONFIRMED);
  });
});

describe("where a repeated press lands", () => {
  const replayed = (status: string, amountOwedCents: number, hasGroup = false) =>
    reply({ id: "booking-1", status, replay: { amountOwedCents, hasGroup } });

  it("takes the card for what the booking owes now, not for this page's price", async () => {
    stubFetch([replayed("PAYMENT_PENDING", 14_000)]);
    const wizard = await wizardAtReview();
    await press(wizard);
    expect(wizard.result.current.step).toBe("pay");
    expect(wizard.result.current.createdBooking).toEqual({ id: "booking-1", status: "PAYMENT_PENDING", amountCents: 14_000 });
  });

  it.each([
    ["an Internet Banking booking opens at its payment", true, "PAYMENT_PENDING", 24_000, "/bookings/booking-1#payment"],
    ["a booking already paid just opens", false, "PAID", 0, "/bookings/booking-1"],
    ["a hold that owes nothing yet just opens", false, "PENDING", 0, "/bookings/booking-1"],
  ])("%s", async (_name, internetBanking, status, owed, href) => {
    stubFetch([replayed(status, owed)]);
    const wizard = await wizardAtReview();
    if (internetBanking) act(() => wizard.result.current.setPaymentMethod("internet_banking"));
    await press(wizard);
    expect(routerMocks.push).toHaveBeenCalledWith(href);
  });

  it.each([
    ["opens the group trip the first press did not get to", false, 1],
    ["leaves alone the group trip the first press opened", true, 0],
  ])("%s", async (_name, hasGroup, opened) => {
    const { groups } = stubFetch([replayed("PENDING", 0, hasGroup)], { groupBookings: true });
    const wizard = await wizardAtReview();
    act(() => wizard.result.current.setGroupTrip(true));
    await press(wizard);
    expect(groups).toHaveLength(opened);
    expect(toastInfo).not.toHaveBeenCalled();
  });
});
