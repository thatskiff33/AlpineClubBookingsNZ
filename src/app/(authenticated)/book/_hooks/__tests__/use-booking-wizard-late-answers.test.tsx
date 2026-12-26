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
    lodges: [{ id: "lodge-1", name: "Alpine Lodge" }],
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
  held = null
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (held && url.includes(held.address)) {
        const { until } = held
        held = null
        await until
      }
      if (init?.method === "DELETE") return Response.json({})
      if (url.includes("/api/bookings/quote")) {
        quotes.push(JSON.parse(String(init?.body)))
        return (
          quoteRefusals.shift() ??
          Response.json({ totalPriceCents: 20_000, availableCreditCents: 0, guests: [] })
        )
      }
      if (url.includes("/api/payments/options")) {
        // Too close to the first of August for a bank transfer.
        return Response.json({
          methods: {
            stripe: { enabled: true, default: true },
            internetBanking: { enabled: !url.includes("2026-08-01") },
          },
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
      quoteRefusals.push(
        Response.json({ code: "BOOKING_MEMBER_NIGHT_CONFLICT", error: "Already booked.", conflicts }, { status: 409 }),
      )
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
  })
})
