// @vitest-environment jsdom

/*
  ALP-1132: a price is asked for on one party and stay. While "Calculating
  price..." shows, the guests step can still be edited and left, so the answer
  can arrive for a booking the member has since changed. It must never set the
  price, move the member on, or say anything about the booking now on the page.
*/

import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MEMBER = { firstName: "Alex", lastName: "Member", ageTier: "ADULT", isMember: true, memberId: "member-1" }
const VISITOR = { firstName: "Robin", lastName: "Visitor", ageTier: "ADULT", isMember: false }

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock("next-auth/react", () => ({
  useSession: () => ({ data: { user: { id: "member-1", role: "MEMBER", accessRoles: [] } } }),
}))

vi.mock("@/lib/access-roles", () => ({ hasAdminAccess: () => false }))

vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ lodgeCapacity: 20 }),
}))

vi.mock("@/components/booking-calendar", () => ({
  BookingCalendar: ({ onDateSelect }: { onDateSelect: (checkIn: string, checkOut: string) => void }) => (
    <>
      <button onClick={() => onDateSelect("2026-08-10", "2026-08-12")}>Two nights</button>
      <button onClick={() => onDateSelect("2026-08-10", "2026-08-13")}>Three nights</button>
    </>
  ),
}))

vi.mock("@/components/guest-form", () => ({
  GuestForm: ({ onGuestsChange }: { onGuestsChange: (guests: unknown[]) => void }) => (
    <>
      <button onClick={() => onGuestsChange([MEMBER])}>One guest</button>
      <button onClick={() => onGuestsChange([MEMBER, VISITOR])}>Two guests</button>
    </>
  ),
}))

vi.mock("@/components/time-picker", () => ({ TimePicker: () => null }))
vi.mock("sonner", () => ({ toast: { info: vi.fn() } }))

import BookPage from "@/app/(authenticated)/book/page"

/** $100 a guest a night, so every party and stay below has its own price. */
const NIGHT_CENTS = 10_000

interface Quote {
  guests: unknown[]
  checkIn: string
  checkOut: string
}

let quotes: Quote[]
/** What a removal from another booking waits for. */
let removal: Promise<void> | undefined
/** The quotes still to be held back, each until its own `release`. */
let holding: Array<{ until: Promise<void>; honourAbort: boolean; answer?: () => Response }>

/**
 * Hold the next quote back. It is answered however the page has moved on, as an
 * answer already in the browser is; `honourAbort` ends it when it is dropped.
 */
function holdNextQuote({ honourAbort = false, answer }: { honourAbort?: boolean; answer?: () => Response } = {}) {
  let release = () => {}
  const until = new Promise<void>((resolve) => {
    release = resolve
  })
  holding.push({ until, honourAbort, answer })
  return () => act(async () => release())
}

const nightsOf = (stay: { checkIn: string; checkOut: string }) =>
  Number(stay.checkOut.slice(-2)) - Number(stay.checkIn.slice(-2))

beforeEach(() => {
  quotes = []
  holding = []
  removal = undefined
  vi.stubGlobal("scrollTo", vi.fn())
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (init?.method === "DELETE") {
        await removal
        return Response.json({})
      }
      if (url.includes("/api/lodges")) {
        return Response.json({ lodges: [{ id: "lodge-1", name: "Alpine Lodge", active: true }] })
      }
      if (url.includes("/api/bookings/quote")) {
        const quote = JSON.parse(String(init?.body)) as Quote
        quotes.push(quote)
        const held = holding.shift()
        if (held) {
          const dropped = new Promise<never>((_, reject) => {
            if (!held.honourAbort) return
            init!.signal!.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")))
          })
          await Promise.race([held.until, dropped])
          if (held.answer) return held.answer()
        }
        const nights = nightsOf(quote)
        return Response.json({
          guests: quote.guests.map(() => ({
            ageTier: "ADULT",
            isMember: true,
            nights,
            priceCents: nights * NIGHT_CENTS,
          })),
          totalPriceCents: quote.guests.length * nights * NIGHT_CENTS,
          availableCreditCents: 0,
        })
      }
      if (url.includes("/api/payments/options")) {
        return Response.json({ methods: { stripe: { enabled: true, default: true } } })
      }
      if (url.includes("/api/availability/check")) {
        return Response.json({ lodgeCapacity: 20, nightDetails: [] })
      }
      if (url.includes("/api/booking-policies/check")) return Response.json({ valid: true })
      if (url.includes("/api/member/subscription-status")) return Response.json({ status: "PAID" })
      if (url.includes("/api/members/family")) return Response.json({ familyMembers: [] })
      if (url.includes("/api/booking-messages")) return Response.json({ messages: {} })
      if (url.includes("/api/work-parties/active")) return Response.json({ events: [] })
      if (url.includes("/api/promo-codes/available")) return Response.json([])
      return Response.json({}, { status: 404 })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }))

/** One guest, two nights, and Continue pressed. */
async function askForPrice() {
  render(<BookPage />)
  await press("Two nights")
  await press("One guest")
  await press("Continue")
  expect(await screen.findByRole("button", { name: "Calculating price..." })).toBeDisabled()
}

function expectStillOnGuests() {
  expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
  expect(screen.queryByRole("button", { name: "Continue to Payment" })).not.toBeInTheDocument()
  expect(screen.queryByText("Total")).not.toBeInTheDocument()
}

const total = async () => (await screen.findByText("Total")).parentElement

describe("a price that arrives after the booking has changed (ALP-1132)", () => {
  it("is not given to a party changed while it was being worked out", async () => {
    const release = holdNextQuote()
    await askForPrice()

    await press("Two guests")
    // Nothing is being worked out for the new party yet, so it can be asked for.
    expectStillOnGuests()
    await release()
    expectStillOnGuests()

    await press("Continue")
    expect(await total()).toHaveTextContent("$400.00")
    expect(quotes.map((quote) => quote.guests.length)).toEqual([1, 2])
  })

  it("is not given to dates changed while it was being worked out", async () => {
    const release = holdNextQuote()
    await askForPrice()

    await press("Back")
    await press("Three nights")
    await screen.findByRole("button", { name: "Continue" })
    expectStillOnGuests()
    await release()
    expectStillOnGuests()

    await press("Continue")
    expect(await total()).toHaveTextContent("$300.00")
    expect(quotes.map(nightsOf)).toEqual([2, 3])
  })

  it("does not take the member back out of the dates step", async () => {
    const release = holdNextQuote()
    await askForPrice()

    await press("Back")
    await screen.findByRole("button", { name: "Three nights" })
    await release()
    expect(screen.getByRole("button", { name: "Three nights" })).toBeInTheDocument()
    expect(screen.queryByText("Total")).not.toBeInTheDocument()

    // The same dates again, and the price is asked for again.
    await press("Two nights")
    await press("Continue")
    expect(await total()).toHaveTextContent("$200.00")
    expect(quotes).toHaveLength(2)
  })

  it("leaves a newer price still being worked out alone", async () => {
    const releaseFirst = holdNextQuote()
    const releaseSecond = holdNextQuote()
    await askForPrice()
    await press("Two guests")
    await press("Continue")
    await waitFor(() => expect(quotes).toHaveLength(2))

    await releaseFirst()
    expect(screen.getByRole("button", { name: "Calculating price..." })).toBeDisabled()
    await releaseSecond()
    expect(await total()).toHaveTextContent("$400.00")
  })

  it.each([
    ["a refusal", { answer: () => Response.json({ error: "Those dates are closed." }, { status: 400 }) }],
    ["an unreadable answer", { answer: () => new Response("<html>", { status: 200 }) }],
    ["the request being dropped", { honourAbort: true }],
  ])("says nothing about %s", async (_name, reply) => {
    const release = holdNextQuote(reply)
    await askForPrice()
    await press("Two guests")
    await release()
    expectStillOnGuests()
    expect(screen.getByRole("alert")).toBeEmptyDOMElement()
  })

  it("is not asked for while the member is being taken out of another booking", async () => {
    const conflictOn = (night: string) => ({
      memberId: "member-1",
      memberName: "Alex Member",
      bookingId: `booking-${night}`,
      guestId: `guest-${night}`,
      conflictingNights: [night],
      isOwnBooking: true,
      canOpenBooking: true,
      canSelfRemove: true,
      isSelfGuest: true,
    })
    const release = holdNextQuote({
      answer: () =>
        Response.json(
          { code: "BOOKING_MEMBER_NIGHT_CONFLICT", conflicts: [conflictOn("2026-08-10"), conflictOn("2026-08-11")] },
          { status: 409 },
        ),
    })
    await askForPrice()
    await release()
    let removed = () => {}
    removal = new Promise<void>((resolve) => {
      removed = resolve
    })
    const removals = () => screen.queryAllByRole("button", { name: "Remove me from this booking" })
    expect(removals()).toHaveLength(2)

    // The first removal has the page: neither Continue nor the other one can run beside it.
    fireEvent.click(removals()[0]!)
    expect(screen.getByRole("button", { name: "Leaving the other booking..." })).toBeDisabled()
    expect(removals()).toHaveLength(1)
    expect(removals()[0]).toBeDisabled()

    await act(async () => removed())
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled()
    fireEvent.click(removals()[0]!)
    expect(await total()).toHaveTextContent("$200.00")
    expect(quotes).toHaveLength(2)
  })

  it("is asked for again after going back from the review", async () => {
    await (async () => {
      render(<BookPage />)
      await press("Two nights")
      await press("One guest")
      await press("Continue")
    })()
    expect(await total()).toHaveTextContent("$200.00")
    await press("Back")
    await press("Continue")
    expect(await total()).toHaveTextContent("$200.00")
    expect(quotes).toHaveLength(2)
  })
})
