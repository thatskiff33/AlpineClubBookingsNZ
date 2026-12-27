// @vitest-environment jsdom

/*
  ALP-1132: the wizard's other answers that can arrive for a booking the member
  has since changed. The price itself is covered on the page, in
  `book-page-late-quote.test.tsx`.
*/

import { act, renderHook, waitFor } from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "member-1", role: "MEMBER", accessRoles: [] } } }),
}))
vi.mock("@/lib/access-roles", () => ({ hasAdminAccess: () => false, hasAccessRole: () => true }))
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ lodgeCapacity: 20 }),
}))
vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({
    lodges: [
      { id: "lodge-1", name: "Alpine Lodge" },
      { id: "lodge-2", name: "River Lodge" },
    ],
    loading: false,
    failed: false,
    forbidden: false,
    reload: vi.fn(),
  }),
}))
vi.mock("sonner", () => ({ toast: { info: vi.fn() } }))

import { useBookingWizard } from "@/app/(authenticated)/book/_hooks/use-booking-wizard"

const ADULT = { firstName: "Alex", lastName: "Member", ageTier: "ADULT" as const, isMember: true, memberId: "member-1" }
const VISITOR = { firstName: "Robin", lastName: "Visitor", ageTier: "ADULT" as const, isMember: false }

const conflictOn = (night: string, id: string) => ({
  memberId: "member-1",
  memberName: "Alex Member",
  bookingId: `booking-${id}`,
  guestId: `guest-${id}`,
  conflictingNights: [night],
  isOwnBooking: true,
  canOpenBooking: true,
  canSelfRemove: true,
  isSelfGuest: true,
})

let quotes: Array<{ guests: unknown[] }>
let quoteRefusals: Response[]
/** What each press of Confirm is refused with, in turn. */
let confirmRefusals: Response[]
/** What each removal is refused with, in turn. None left: it works. */
let removalRefusals: Response[]
/** Set to have payment options answered with a server fault. */
let optionsFail: boolean
/** What the next request at that address gets, in place of the ordinary answer. */
let datesAnswer: { address: string; reply: Response } | null
/** While set, the next request at that address waits for `release`. */
let held: { address: string; until: Promise<void> } | null

function holdNext(address: string) {
  let release = () => {}
  const until = new Promise<void>((resolve) => {
    release = resolve
  })
  held = { address, until }
  return () => act(async () => release())
}

beforeEach(() => {
  quotes = []
  quoteRefusals = []
  confirmRefusals = []
  removalRefusals = []
  optionsFail = false
  held = null
  datesAnswer = null
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const taken = datesAnswer && url.includes(datesAnswer.address) ? datesAnswer.reply : null
      if (taken) datesAnswer = null
      if (held && url.includes(held.address)) {
        const { until } = held
        held = null
        await until
      }
      if (taken) return taken
      if (init?.method === "DELETE") return removalRefusals.shift() ?? Response.json({})
      if (url.includes("/api/bookings/quote")) {
        quotes.push(JSON.parse(String(init?.body)))
        return (
          quoteRefusals.shift() ??
          Response.json({ totalPriceCents: 20_000, availableCreditCents: 0, guests: [] })
        )
      }
      if (url === "/api/bookings") return confirmRefusals.shift()!
      if (url.includes("/api/payments/options")) {
        if (optionsFail) return Response.json({ error: "Fault." }, { status: 500 })
        // Too close to the first of August for a bank transfer. No date passes, as on the server.
        return Response.json({
          methods: {
            stripe: { enabled: true, default: true },
            internetBanking: url.includes("2026-08-01")
              ? { enabled: false, unavailableReason: "Too close to check-in." }
              : { enabled: true, holdPolicy: { summary: "Held for five days." } },
          },
          groupBookingsEnabled: true,
        })
      }
      if (url.includes("/api/work-parties/active")) {
        const [, checkIn] = /checkIn=([\d-]+)/.exec(url)!
        return Response.json({ events: [{ id: `event-${checkIn}`, name: `Work party ${checkIn}` }] })
      }
      if (url.includes("/api/availability/check")) return Response.json({ lodgeCapacity: 20, nightDetails: [] })
      if (url.includes("/api/booking-policies/check")) return Response.json({ valid: true })
      if (url.includes("/api/members/family")) return Response.json({ familyMembers: [] })
      if (url.includes("/api/member/subscription-status")) return Response.json({ status: "PAID" })
      if (url.includes("/api/booking-messages")) return Response.json({ messages: {} })
      if (url.includes("/api/promo-codes/available")) return Response.json([])
      return Response.json({}, { status: 404 })
    }),
  )
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function wizard() {
  const { result } = renderHook(() => useBookingWizard())
  await act(async () => result.current.handleLodgeChange("lodge-1"))
  return result
}

type Wizard = Awaited<ReturnType<typeof wizard>>
const pick = (page: Wizard, checkIn: string, checkOut: string) =>
  act(async () => page.current.handleDateSelect(checkIn, checkOut))
const price = (page: Wizard) => act(async () => page.current.handleGuestsDone())
const confirm = (page: Wizard) => act(async () => page.current.handleSubmit())

const alreadyBooked = (...conflicts: ReturnType<typeof conflictOn>[]) =>
  Response.json({ code: "BOOKING_MEMBER_NIGHT_CONFLICT", error: "Already booked.", conflicts }, { status: 409 })

/** Everything the page says about Internet Banking, and whether group trips are offered. */
const offered = (page: Wizard) => ({
  enabled: page.current.internetBankingEnabled,
  reason: page.current.internetBankingUnavailableReason,
  hold: page.current.internetBankingHoldSummary,
  groupTrips: page.current.groupBookingsEnabled,
})
const NOT_ANSWERED = { enabled: false, reason: null, hold: null, groupTrips: true }
const AVAILABLE = { ...NOT_ANSWERED, enabled: true, hold: "Held for five days." }
const TOO_CLOSE = { ...NOT_ANSWERED, reason: "Too close to check-in." }

describe("answers that arrive after the booking has changed (ALP-1132)", () => {
  it("does not offer Internet Banking because an earlier check-in could use it", async () => {
    const page = await wizard()
    const release = holdNext("/api/payments/options?checkIn=2026-09-01")
    await pick(page, "2026-09-01", "2026-09-03")
    await pick(page, "2026-08-01", "2026-08-03")
    expect(page.current.internetBankingEnabled).toBe(false)
    await release()
    expect(page.current.internetBankingEnabled).toBe(false)

    await pick(page, "2026-09-01", "2026-09-03")
    await waitFor(() => expect(page.current.internetBankingEnabled).toBe(true))
  })

  it("does not take Internet Banking away because an earlier check-in could not use it", async () => {
    const page = await wizard()
    const release = holdNext("/api/payments/options?checkIn=2026-08-01")
    await pick(page, "2026-08-01", "2026-08-03")
    await pick(page, "2026-09-01", "2026-09-03")
    expect(offered(page)).toEqual(AVAILABLE)
    await release()
    expect(offered(page)).toEqual(AVAILABLE)
  })

  it("does not offer Internet Banking on the review from an earlier check-in's answer", async () => {
    const page = await wizard()
    await pick(page, "2026-09-01", "2026-09-03")
    act(() => page.current.handleGuestsChange([ADULT]))
    await price(page)
    act(() => page.current.setPaymentMethod("internet_banking"))
    expect(page.current.paymentMethod).toBe("internet_banking")
    expect(offered(page)).toEqual(AVAILABLE)

    act(() => page.current.setStep("dates"))
    const release = holdNext("/api/payments/options?checkIn=2026-08-01")
    await pick(page, "2026-08-01", "2026-08-03")
    await price(page)
    expect(page.current.step).toBe("review")
    expect(page.current.showPaymentMethodChoice).toBe(true)
    expect(offered(page)).toEqual(NOT_ANSWERED)
    expect(page.current.paymentMethod).toBe("stripe")
    // Nor can it be left chosen while it is not on offer.
    act(() => page.current.setPaymentMethod("internet_banking"))
    expect(page.current.paymentMethod).toBe("stripe")

    await release()
    expect(offered(page)).toEqual(TOO_CLOSE)
  })

  it("does not offer Internet Banking from the answer given before any date was picked", async () => {
    const page = await wizard()
    await waitFor(() => expect(page.current.groupBookingsEnabled).toBe(true))
    const release = holdNext("/api/payments/options?checkIn=2026-08-01")
    await pick(page, "2026-08-01", "2026-08-03")
    expect(offered(page)).toEqual(NOT_ANSWERED)
    await release()
    expect(offered(page)).toEqual(TOO_CLOSE)
  })

  it("keeps group trips, but not Internet Banking, when the new check-in's answer fails", async () => {
    const page = await wizard()
    await pick(page, "2026-09-01", "2026-09-03")
    expect(offered(page)).toEqual(AVAILABLE)
    optionsFail = true
    await pick(page, "2026-10-01", "2026-10-03")
    expect(offered(page)).toEqual(NOT_ANSWERED)
  })

  // ALP-1186: the beds and the rules each refuse late, over a newer choice that was accepted.
  describe.each(["/api/availability/check", "/api/booking-policies/check"])("a late refusal from %s", (address) => {
    it.each<[string, () => Response]>([
      ["429", () => Response.json({ error: "Too many requests." }, { status: 429 })],
      ["403", () => Response.json({ error: "You cannot book this lodge." }, { status: 403 })],
      ["502", () => new Response("<html>Bad gateway</html>", { status: 502 })],
    ])("%s says nothing about dates since changed", async (_status, refusal) => {
      const page = await wizard()
      datesAnswer = { address, reply: refusal() }
      const release = holdNext(address)
      act(() => void page.current.handleDateSelect("2026-08-01", "2026-08-03"))
      await waitFor(() => expect(held).toBeNull())
      await pick(page, "2026-09-01", "2026-09-03")
      const settled = { step: "guests", error: "", checkIn: "2026-09-01", checkOut: "2026-09-03", lodgeCapacity: 20 }
      expect(page.current).toMatchObject(settled)
      await release()
      expect(page.current).toMatchObject(settled)
    })

    it("says nothing at a lodge since chosen", async () => {
      const page = await wizard()
      datesAnswer = { address, reply: Response.json({}, { status: 500 }) }
      const release = holdNext(address)
      act(() => void page.current.handleDateSelect("2026-08-01", "2026-08-03"))
      await waitFor(() => expect(held).toBeNull())
      await act(async () => page.current.handleLodgeChange("lodge-2"))
      await release()
      expect(page.current).toMatchObject({ step: "dates", error: "", checkIn: null, checkOut: null })
    })
  })

  // The stub answers whatever was aborted, as a reply already on its way when the member chose again.
  it.each(["/api/availability/check", "/api/booking-policies/check"])(
    "does not let a late yes from %s open the guests step or fill in the nights of dates since changed",
    async (address) => {
      // A night in both stays, full in the late answer: kept, it would call the newer stay short.
      const late = [{ date: "2026-09-01", availableBeds: 0 }]
      const page = await wizard()
      act(() => page.current.handleGuestsChange([ADULT]))
      datesAnswer = { address, reply: Response.json({ valid: true, lodgeCapacity: 7, nightDetails: late }) }
      const release = holdNext(address)
      act(() => void page.current.handleDateSelect("2026-08-31", "2026-09-03"))
      await waitFor(() => expect(held).toBeNull())
      // The newer choice is still being checked when the older answer lands.
      const releaseNewer = holdNext("/api/availability/check?checkIn=2026-09-01")
      act(() => void page.current.handleDateSelect("2026-09-01", "2026-09-03"))
      await waitFor(() => expect(held).toBeNull())
      await release()
      expect(page.current.capacityShortNights).toEqual([])
      expect(page.current).toMatchObject({ step: "dates", error: "", checkIn: "2026-09-01", lodgeCapacity: 20 })
      await releaseNewer()
      expect(page.current).toMatchObject({ step: "guests", error: "", checkIn: "2026-09-01", lodgeCapacity: 20 })
    },
  )

  it("does not offer the work party of dates since changed", async () => {
    const page = await wizard()
    await pick(page, "2026-08-01", "2026-08-03")
    act(() => page.current.handleGuestsChange([ADULT]))
    const release = holdNext("/api/work-parties/active")
    await price(page)
    act(() => page.current.setStep("guests"))
    await pick(page, "2026-09-01", "2026-09-03")
    await release()
    expect(page.current.activeWorkPartyEvents).toEqual([])

    await price(page)
    expect(page.current.activeWorkPartyEvents).toMatchObject([{ id: "event-2026-09-01" }])
  })

  describe("removing the member from another booking", () => {
    async function removing(...conflicts: ReturnType<typeof conflictOn>[]) {
      quoteRefusals.push(alreadyBooked(...conflicts))
      const page = await wizard()
      await pick(page, "2026-08-01", "2026-08-03")
      act(() => page.current.handleGuestsChange([ADULT]))
      await price(page)
      expect(page.current.memberNightConflicts).toHaveLength(conflicts.length)
      const release = holdNext("/guests/guest-")
      act(() => void page.current.handleRemoveConflictGuest(page.current.memberNightConflicts[0]!))
      return { page, release }
    }

    it("prices the same party again", async () => {
      const { page, release } = await removing(conflictOn("2026-08-01", "a"))
      await release()
      expect(page.current.step).toBe("review")
      expect(quotes).toHaveLength(2)
    })

    it.each([
      ["the only conflict", [conflictOn("2026-08-01", "a")]],
      ["one of two conflicts", [conflictOn("2026-08-01", "a"), conflictOn("2026-08-02", "b")]],
    ])("does not price, or warn about, a party changed meanwhile: %s", async (_name, conflicts) => {
      const { page, release } = await removing(...conflicts)
      expect(page.current.error).not.toBe("")
      act(() => page.current.handleGuestsChange([ADULT, VISITOR]))
      await release()
      expect(page.current.memberNightConflicts).toEqual([])
      expect(page.current.removingConflictGuestId).toBeNull()
      expect(page.current.error).toBe("")
      expect(quotes).toHaveLength(1)
    })

    it("does not move a member on who has gone back a step", async () => {
      const { page, release } = await removing(conflictOn("2026-08-01", "a"))
      act(() => page.current.setStep("dates"))
      await release()
      expect(page.current.step).toBe("dates")
      expect(page.current.memberNightConflicts).toEqual([])
      expect(quotes).toHaveLength(1)
    })

    it("still shows the other conflict to a member who has gone back a step", async () => {
      const { page, release } = await removing(conflictOn("2026-08-01", "a"), conflictOn("2026-08-02", "b"))
      const both = page.current.error
      act(() => page.current.setStep("dates"))
      await release()
      expect(page.current.memberNightConflicts).toMatchObject([{ bookingId: "booking-b" }])
      // With no message the page draws no box, so the other conflict would go with it.
      expect(page.current.error).not.toBe("")
      expect(page.current.error).not.toBe(both)
      expect(quotes).toHaveLength(1)
    })

    it("leaves a member who pressed it on the dates step there", async () => {
      quoteRefusals.push(alreadyBooked(conflictOn("2026-08-01", "a")))
      const page = await wizard()
      await pick(page, "2026-08-01", "2026-08-03")
      act(() => page.current.handleGuestsChange([ADULT]))
      await price(page)
      act(() => page.current.setStep("dates"))
      expect(page.current.error).not.toBe("")

      await act(async () => page.current.handleRemoveConflictGuest(page.current.memberNightConflicts[0]!))
      expect(page.current.step).toBe("dates")
      expect(page.current.memberNightConflicts).toEqual([])
      expect(page.current.error).toBe("")
      expect(quotes).toHaveLength(1)
    })

    it.each([
      ["keeps a newer refusal", () => Response.json({ error: "A newer refusal." }, { status: 400 }), "A newer refusal."],
      ["clears the same refusal given again", () => alreadyBooked(conflictOn("2026-08-01", "a")), ""],
    ])("on the review, %s", async (_name, secondRefusal, message) => {
      const page = await wizard()
      await pick(page, "2026-08-01", "2026-08-03")
      act(() => page.current.handleGuestsChange([ADULT]))
      await price(page)
      confirmRefusals.push(alreadyBooked(conflictOn("2026-08-01", "a")), secondRefusal())
      await confirm(page)
      expect(page.current.memberNightConflicts).toHaveLength(1)
      const release = holdNext("/guests/guest-")
      act(() => void page.current.handleRemoveConflictGuest(page.current.memberNightConflicts[0]!))
      await confirm(page)
      expect(page.current.error).not.toBe("")
      await release()
      expect(page.current.memberNightConflicts).toEqual([])
      expect(page.current.error).toBe(message)
      expect(page.current.step).toBe("review")
      expect(quotes).toHaveLength(1)
    })

    it("clears a conflict's message given while a failed removal was tried again", async () => {
      const page = await wizard()
      await pick(page, "2026-08-01", "2026-08-03")
      act(() => page.current.handleGuestsChange([ADULT]))
      await price(page)
      confirmRefusals.push(alreadyBooked(conflictOn("2026-08-01", "a")), alreadyBooked(conflictOn("2026-08-01", "a")))
      await confirm(page)
      const conflict = page.current.memberNightConflicts[0]!
      removalRefusals.push(Response.json({ error: "Not removed." }, { status: 500 }))
      await act(async () => page.current.handleRemoveConflictGuest(conflict))
      expect(page.current.error).toBe("Not removed.")

      const release = holdNext("/guests/guest-")
      act(() => void page.current.handleRemoveConflictGuest(conflict))
      await confirm(page)
      expect(page.current.error).toContain("already")
      await release()
      expect(page.current.memberNightConflicts).toEqual([])
      expect(page.current.error).toBe("")
    })
  })
})
