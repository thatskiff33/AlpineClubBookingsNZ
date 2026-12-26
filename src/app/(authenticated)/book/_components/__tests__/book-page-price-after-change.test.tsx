// @vitest-environment jsdom

/*
  ALP-1133: a guest or date change takes off the member's promo codes and
  unticks account credit, because both were worked out for the booking as it
  was. The review must say so, or a total without the discount passes for one
  with it.
*/

import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MEMBER = {
  firstName: "Alex",
  lastName: "Member",
  ageTier: "ADULT" as const,
  isMember: true,
  memberId: "member-1",
}
const VISITOR = { firstName: "Robin", lastName: "Visitor", ageTier: "ADULT" as const, isMember: false }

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
import { clearWizardWork, saveWizardWork } from "@/lib/booking-wizard-work"

/** $100 a guest a night, so every party and stay below has its own price. */
const NIGHT_CENTS = 10_000
const DISCOUNT_CENTS = 5_000

const nightsOf = (stay: { checkIn: string; checkOut: string }) =>
  Number(stay.checkOut.slice(-2)) - Number(stay.checkIn.slice(-2))

beforeEach(() => {
  vi.stubGlobal("scrollTo", vi.fn())
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (url.includes("/api/lodges")) {
        return Response.json({ lodges: [{ id: "lodge-1", name: "Alpine Lodge", active: true }] })
      }
      if (url.includes("/api/bookings/quote")) {
        const priceCents = nightsOf(body) * NIGHT_CENTS
        return Response.json({
          guests: body.guests.map(() => ({ ageTier: "ADULT", isMember: true, nights: nightsOf(body), priceCents })),
          totalPriceCents: body.guests.length * priceCents,
          availableCreditCents: 90_000,
          promoCodesEnabled: true,
        })
      }
      if (url.includes("/api/promo-codes/guest-codes")) return Response.json({ multiPromoCodes: false, guests: [] })
      if (url.includes("/api/promo-codes/available")) return Response.json([])
      if (url.includes("/api/promo-codes/validate")) {
        const totalPriceCents = body.guests.length * nightsOf(body) * NIGHT_CENTS
        return Response.json({
          valid: true,
          codes: body.codes.map(({ code }: { code: string }) => ({
            code,
            valid: true,
            type: "FIXED_AMOUNT",
            discountCents: DISCOUNT_CENTS,
            promoAdjustmentCents: -DISCOUNT_CENTS,
          })),
          discountCents: DISCOUNT_CENTS,
          promoAdjustmentCents: -DISCOUNT_CENTS,
          totalPriceCents,
          finalPriceCents: totalPriceCents - DISCOUNT_CENTS,
        })
      }
      if (url.includes("/api/payments/options")) {
        return Response.json({ methods: { stripe: { enabled: true, default: true } } })
      }
      if (url.includes("/api/availability/check")) return Response.json({ lodgeCapacity: 20, nightDetails: [] })
      if (url.includes("/api/booking-policies/check")) return Response.json({ valid: true })
      if (url.includes("/api/member/subscription-status")) return Response.json({ status: "PAID" })
      if (url.includes("/api/members/family")) return Response.json({ familyMembers: [] })
      if (url.includes("/api/booking-messages")) return Response.json({ messages: {} })
      if (url.includes("/api/work-parties/active")) return Response.json({ events: [] })
      return Response.json({}, { status: 404 })
    }),
  )
})

afterEach(() => {
  cleanup()
  clearWizardWork()
  vi.unstubAllGlobals()
})

const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }))
const creditBox = () => screen.getByRole("checkbox", { name: "Apply credit to this booking" })
const notice = () => screen.queryByText("The price was worked out again for these guests and dates")
const noticeTakesFocus = () => waitFor(() => expect(notice()?.closest("[role=status]")).toHaveFocus())
const CODE_CAME_OFF = "Promo code EARLY10 was taken off. Apply it again below if this booking should still have it."
const CREDIT_CAME_OFF = "Account credit was unticked. Tick it again below to use it."

async function toReview() {
  await press("Continue")
  await screen.findByRole("heading", { name: "Booking Summary" })
}

async function applyCode() {
  fireEvent.change(await screen.findByPlaceholderText("Enter promo code"), { target: { value: "EARLY10" } })
  await press("Apply")
  await screen.findByRole("button", { name: "Remove EARLY10" })
}

/** One guest, two nights, at review with the code on and credit ticked: nothing left to pay. */
async function reviewWithCodeAndCredit() {
  render(<BookPage />)
  await press("Two nights")
  await press("One guest")
  await toReview()
  await applyCode()
  fireEvent.click(creditBox())
  expect(screen.getByText("Remaining to pay").parentElement).toHaveTextContent("$0.00")
  expect(notice()).not.toBeInTheDocument()
}

/** The full price of the booking as it now is, and what came off it. */
function expectBothCameOff(dollars: string) {
  expect(screen.getByText("Total").parentElement).toHaveTextContent(dollars)
  expect(screen.queryByRole("button", { name: "Remove EARLY10" })).not.toBeInTheDocument()
  expect(creditBox()).not.toBeChecked()
  expect(screen.getByText(CODE_CAME_OFF)).toBeInTheDocument()
  expect(screen.getByText(CREDIT_CAME_OFF)).toBeInTheDocument()
}

describe("what the member is told about a promo code and account credit (ALP-1133)", () => {
  it("names both once the guests are edited", async () => {
    await reviewWithCodeAndCredit()
    await press("Back")
    await press("Two guests")
    await toReview()
    expectBothCameOff("$400.00")
    // The page keeps its scroll from the long guest form, so the note must come to the member.
    await noticeTakesFocus()
  })

  it("names both once the dates change", async () => {
    await reviewWithCodeAndCredit()
    await press("Back")
    await press("Back")
    await press("Three nights")
    await toReview()
    expectBothCameOff("$300.00")
  })

  it("drops each line as that choice is made again, and then the note", async () => {
    await reviewWithCodeAndCredit()
    await press("Back")
    await press("Two guests")
    await toReview()

    // The note takes focus just after the review appears, so the member can only move on from it then.
    await noticeTakesFocus()
    creditBox().focus()
    fireEvent.click(creditBox())
    expect(screen.queryByText(CREDIT_CAME_OFF)).not.toBeInTheDocument()
    expect(screen.getByText(CODE_CAME_OFF)).toBeInTheDocument()
    // Still up for the code, but it only calls for attention once.
    expect(creditBox()).toHaveFocus()
    await applyCode()
    expect(notice()).not.toBeInTheDocument()
  })

  it("says nothing when the member goes back and changes nothing", async () => {
    await reviewWithCodeAndCredit()
    await press("Back")
    await toReview()
    expect(screen.getByRole("button", { name: "Remove EARLY10" })).toBeInTheDocument()
    expect(creditBox()).toBeChecked()
    expect(notice()).not.toBeInTheDocument()
  })

  it("says nothing when the member's kept work is put back, credit tick and all", async () => {
    saveWizardWork({
      memberId: "member-1",
      lodgeId: "lodge-1",
      checkIn: "2026-08-10",
      checkOut: "2026-08-12",
      step: "review",
      guests: [MEMBER],
      notes: "",
      perGuestDatesEnabled: false,
      multiDateRangesEnabled: false,
      expectedArrivalTime: null,
      requestedRoomId: null,
      cancelIfGuestsBumped: false,
      groupTrip: false,
      groupPaymentMode: "EACH_PAYS_OWN",
      memberReviewJustification: "",
      useCredit: true,
      attendingWorkParty: false,
      selectedWorkPartyEventId: null,
      waitlistAlternateLodgeIds: [],
      selfSeedSettled: true,
      attemptKey: null,
    })
    render(<BookPage />)
    expect(await screen.findByText("Remaining to pay")).toBeInTheDocument()
    expect(screen.getByText("We kept the booking you were working on in this tab.")).toBeInTheDocument()
    expect(creditBox()).toBeChecked()
    expect(notice()).not.toBeInTheDocument()
  })
})
