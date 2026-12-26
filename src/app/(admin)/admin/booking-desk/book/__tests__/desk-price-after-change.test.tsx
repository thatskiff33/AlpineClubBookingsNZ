// @vitest-environment jsdom

/*
  ALP-1112: a promo code's discount is a sum worked out for one party and stay.
  Changing either on the booking desk must never leave the old sum on the new
  price, and the officer must be told what came off.
*/

import "@testing-library/jest-dom/vitest"
import { useEffect } from "react"
import { act, cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MEMBERS = [
  { id: "member-1", firstName: "Alex", lastName: "Member", email: "alex@example.test", ageTier: "ADULT" },
  { id: "member-2", firstName: "Bo", lastName: "Other", email: "bo@example.test", ageTier: "ADULT" },
]
const VISITOR = { firstName: "Robin", lastName: "Visitor", ageTier: "ADULT", isMember: false }
const SECOND_VISITOR = { ...VISITOR, firstName: "Jo" }

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))

// A partial mock: `ViewOnlyActionButton` reads a constant from this module.
vi.mock(import("@/hooks/use-admin-area-edit-access"), async (importOriginal) => ({
  ...(await importOriginal()),
  useAdminAreaEditAccess: () => true,
  useAdminAreaViewAccess: () => true,
}))

vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ lodgeCapacity: 30 }),
}))

vi.mock("@/components/admin/member-picker", () => ({
  MemberPicker: ({ onSelect }: { onSelect: (member: (typeof MEMBERS)[number]) => void }) =>
    MEMBERS.map((member) => (
      <button key={member.id} onClick={() => onSelect(member)}>
        Pick {member.firstName}
      </button>
    )),
}))

vi.mock("@/components/admin/non-member-contact-form", () => ({
  NonMemberContactForm: () => null,
}))

vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({
    lodges: [
      { id: "lodge-a", name: "Lodge A" },
      { id: "lodge-b", name: "Lodge B" },
    ],
    loading: false,
    failed: false,
    forbidden: false,
    reload: vi.fn(),
  }),
  LodgeSelect: ({ value, onChange }: { value: string | null; onChange: (lodgeId: string | null) => void }) => {
    useEffect(() => {
      if (value === null) onChange("lodge-a")
    }, [onChange, value])
    return <button onClick={() => onChange("lodge-b")}>Move to Lodge B</button>
  },
}))

vi.mock("@/components/booking-calendar", () => ({
  BookingCalendar: ({ onDateSelect }: { onDateSelect: (checkIn: string, checkOut: string) => Promise<void> }) => (
    <>
      <button onClick={() => void onDateSelect("2026-08-10", "2026-08-12")}>Two nights</button>
      <button onClick={() => void onDateSelect("2026-08-10", "2026-08-13")}>Three nights</button>
    </>
  ),
}))

vi.mock("@/components/guest-form", () => ({
  GuestForm: ({ onGuestsChange }: { onGuestsChange: (guests: unknown[]) => void }) => (
    <>
      <button onClick={() => onGuestsChange([VISITOR])}>One visitor</button>
      <button onClick={() => onGuestsChange([VISITOR, SECOND_VISITOR])}>Two visitors</button>
    </>
  ),
}))

import AdminBookPage from "@/app/(admin)/admin/booking-desk/book/page"
import { CREATE_UNCONFIRMED } from "@/app/(admin)/admin/booking-desk/book/_lib/booking-create-refusals"
import { BOOKING_ATTEMPT_DIFFERENT_CODE, differentAttemptMessage } from "@/lib/booking-create-attempt"

interface Press {
  promoCode?: string
  promoCodes?: unknown
  applyCreditCents?: number
  guests: unknown[]
  attempt: { key: string; quotedPriceCents: number; useCredit: boolean }
}

/** $100 a guest a night, so every party and stay below has its own price. */
const NIGHT_CENTS = 10_000

let discountCents: number
let availableCreditCents: number
let internetBanking: boolean
let ownDependants: unknown[]
let answers: Array<() => Response>
let presses: Press[]
/** While set, the next answer at that address waits for `release`. */
let held: { address: string; release: () => void; until: Promise<void> } | null

function holdNext(address: string) {
  let release = () => {}
  const until = new Promise<void>((resolve) => {
    release = resolve
  })
  held = { address, release, until }
  return () => act(async () => release())
}

const nightsOf = (stay: { checkIn: string; checkOut: string }) =>
  Number(stay.checkOut.slice(-2)) - Number(stay.checkIn.slice(-2))

beforeEach(() => {
  discountCents = 5_000
  availableCreditCents = 0
  internetBanking = false
  ownDependants = []
  answers = []
  presses = []
  held = null
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const body = init?.body ? JSON.parse(String(init.body)) : {}
      if (held && url.includes(held.address)) {
        const { until } = held
        held = null
        await until
      }
      if (/\/api\/bookings(\?.*)?$/.test(url)) {
        presses.push(body as Press)
        return (answers.shift() ?? (() => Response.json({ id: "booking-new" }, { status: 201 })))()
      }
      if (url.includes("/api/admin/bookings/eligible-family")) {
        return Response.json({
          familyMembers: [{ id: "member-3", firstName: "Casey", lastName: "Member", ageTier: "ADULT", relationship: "partner" }],
          ownDependants,
        })
      }
      if (url.includes("/api/availability/check")) {
        return Response.json({ minAvailable: 20, lodgeCapacity: 30, nightDetails: [{ occupiedBeds: 10, availableBeds: 20 }] })
      }
      if (url.includes("/api/payments/options")) {
        return Response.json({ methods: { internetBanking: { enabled: internetBanking } } })
      }
      if (url.includes("/api/bookings/quote")) {
        const priceCents = nightsOf(body) * NIGHT_CENTS
        return Response.json({
          guests: body.guests.map((guest: object) => ({ ...guest, nights: nightsOf(body), priceCents })),
          totalPriceCents: body.guests.length * priceCents,
          availableCreditCents,
        })
      }
      if (url.includes("/api/promo-codes/guest-codes")) return Response.json({ multiPromoCodes: false, guests: [] })
      if (url.includes("/api/promo-codes/validate")) {
        const totalPriceCents = body.guests.length * nightsOf(body) * NIGHT_CENTS
        return Response.json({
          valid: true,
          codes: body.codes.map(({ code }: { code: string }) => ({
            code,
            valid: true,
            type: "FIXED_AMOUNT",
            discountCents,
            promoAdjustmentCents: -discountCents,
          })),
          discountCents,
          promoAdjustmentCents: -discountCents,
          totalPriceCents,
          finalPriceCents: totalPriceCents - discountCents,
        })
      }
      return Response.json({})
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }))
const reviewStep = () => screen.findByRole("heading", { name: "Booking Summary" })
const total = () => screen.getByText(/^(Total|Remaining to pay)$/).nextElementSibling?.textContent
const notice = () => screen.queryByText("The price was worked out again for these guests and dates")
const CODE_CAME_OFF = "Promo code EARLY10 was taken off. Apply it again below if this booking should still have it."
const CREDIT_CAME_OFF = "Account credit was unticked. Tick it again below to use it."

async function toReview() {
  await click("Continue")
  await reviewStep()
}

async function typeCode(code = "EARLY10") {
  fireEvent.change(screen.getByPlaceholderText("Enter promo code"), { target: { value: code } })
  await click("Apply")
}

async function applyCode(code = "EARLY10") {
  await typeCode(code)
  await screen.findByRole("button", { name: `Remove ${code}` })
}

/** One visitor, two nights, $200: at review. */
async function reachReview() {
  render(<AdminBookPage />)
  await click("Pick Alex")
  await click("Two nights")
  await click("One visitor")
  await toReview()
}

async function press() {
  const sent = presses.length
  await click("Confirm Booking")
  await click("Create without emailing")
  await waitFor(() => expect(presses).toHaveLength(sent + 1))
}

/** The page asks the undiscounted price, says why, and sends exactly that. */
async function expectCodeDropped(dollars: string, cents: number) {
  expect(total()).toBe(dollars)
  expect(screen.queryByText("Promo adjustment (EARLY10)")).not.toBeInTheDocument()
  expect(screen.getByText(CODE_CAME_OFF)).toBeInTheDocument()
  await press()
  expect(presses.at(-1)).not.toHaveProperty("promoCode")
  expect(presses.at(-1)).not.toHaveProperty("promoCodes")
  expect(presses.at(-1)!.attempt.quotedPriceCents).toBe(cents)
}

describe("a promo code applied before the booking changes", () => {
  it("comes off when the guests are edited", async () => {
    await reachReview()
    await applyCode()
    expect(total()).toBe("$150.00")
    expect(notice()).not.toBeInTheDocument()
    await click("Back")
    await click("Two visitors")
    await toReview()
    await waitFor(() => expect(notice()?.closest("[role=status]")).toHaveFocus())
    await expectCodeDropped("$400.00", 40_000)
  })

  it("comes off when a family member is added", async () => {
    await reachReview()
    await applyCode()
    await click("Back")
    await click("+ Casey Member (ADULT)")
    await toReview()
    await expectCodeDropped("$400.00", 40_000)
  })

  it("comes off when the dates change", async () => {
    await reachReview()
    await applyCode()
    await click("Back")
    await click("Back")
    await click("Three nights")
    await toReview()
    await expectCodeDropped("$300.00", 30_000)
  })

  it("comes off when the lodge changes", async () => {
    await reachReview()
    await applyCode()
    await click("Back")
    await click("Back")
    await click("Move to Lodge B")
    await click("Two nights")
    await toReview()
    await expectCodeDropped("$200.00", 20_000)
  })

  it("comes off when a guest is booked as the member's dependant instead", async () => {
    ownDependants = [{ id: "member-3", firstName: "Robin", lastName: "Visitor" }]
    render(<AdminBookPage />)
    await click("Pick Alex")
    await click("Two nights")
    await click("One visitor")
    await click("This is a different person with the same name")
    await toReview()
    await applyCode()
    await click("Back")
    await click("Change this answer")
    await click("This is Alex's dependant — book them as a member")
    await toReview()
    await expectCodeDropped("$200.00", 20_000)
  })

  it("stays on when the officer goes back and changes nothing", async () => {
    await reachReview()
    await applyCode()
    await click("Back")
    await toReview()
    expect(total()).toBe("$150.00")
    expect(notice()).not.toBeInTheDocument()
  })

  it("does not come back with an answer that was still on its way", async () => {
    await reachReview()
    const release = holdNext("/api/promo-codes/validate")
    await typeCode()
    await click("Back")
    await click("Two visitors")
    await toReview()
    await release()
    expect(total()).toBe("$400.00")
    expect(screen.queryByRole("button", { name: "Remove EARLY10" })).not.toBeInTheDocument()
  })

  it("no longer hides the choice of payment method", async () => {
    internetBanking = true
    discountCents = 20_000
    await reachReview()
    expect(await screen.findByText("Internet Banking")).toBeInTheDocument()
    await applyCode()
    expect(total()).toBe("$0.00")
    expect(screen.queryByText("Internet Banking")).not.toBeInTheDocument()
    await click("Back")
    await click("One visitor")
    await toReview()
    expect(screen.getByText("Internet Banking")).toBeInTheDocument()
  })
})

describe("what the officer is told", () => {
  it("goes once the code is applied again", async () => {
    await reachReview()
    await applyCode()
    await click("Back")
    await click("Two visitors")
    await click("One visitor")
    await toReview()
    expect(notice()).toBeInTheDocument()
    await applyCode()
    expect(notice()).not.toBeInTheDocument()
  })

  it("goes once another code is applied in its place, and then names only that one", async () => {
    await reachReview()
    await applyCode()
    await click("Back")
    await click("Two visitors")
    await toReview()
    await applyCode("WINTER")
    expect(notice()).not.toBeInTheDocument()
    await click("Back")
    await click("One visitor")
    await toReview()
    expect(
      screen.getByText("Promo code WINTER was taken off. Apply it again below if this booking should still have it."),
    ).toBeInTheDocument()
  })

  it("covers the credit tick, which then asks for the new price", async () => {
    availableCreditCents = 90_000
    await reachReview()
    await applyCode()
    fireEvent.click(screen.getByRole("checkbox", { name: "Apply credit to this booking" }))
    await click("Back")
    await click("Two visitors")
    await toReview()
    expect(screen.getByRole("checkbox", { name: "Apply credit to this booking" })).not.toBeChecked()
    expect(screen.getByText(CREDIT_CAME_OFF)).toBeInTheDocument()
    fireEvent.click(screen.getByRole("checkbox", { name: "Apply credit to this booking" }))
    expect(screen.queryByText(CREDIT_CAME_OFF)).not.toBeInTheDocument()
    await press()
    expect(presses[0].applyCreditCents).toBe(40_000)
  })

  it("does not follow the officer to another member's booking", async () => {
    await reachReview()
    await applyCode()
    await click("Pick Bo")
    await click("Two nights")
    await click("One visitor")
    await toReview()
    expect(total()).toBe("$200.00")
    expect(notice()).not.toBeInTheDocument()
  })
})

it("ignores a price still being worked out for the guests just replaced", async () => {
  render(<AdminBookPage />)
  await click("Pick Alex")
  await click("Two nights")
  await click("One visitor")
  const release = holdNext("/api/bookings/quote")
  await click("Continue")
  await click("Two visitors")
  await release()
  expect(screen.queryByRole("heading", { name: "Booking Summary" })).not.toBeInTheDocument()
  await toReview()
  expect(total()).toBe("$400.00")
})

it("keeps the key for a Confirm repeated after a change, and sends the price now shown", async () => {
  const different = differentAttemptMessage("PENDING", "10 Aug 2026 to 12 Aug 2026", "Alex Member")
  answers = [
    () => {
      throw new TypeError("Failed to fetch")
    },
    () => Response.json({ error: different, code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-1" }, { status: 409 }),
  ]
  await reachReview()
  await applyCode()
  await press()
  await screen.findByText(CREATE_UNCONFIRMED)
  await click("Back")
  await click("Two visitors")
  await toReview()
  await press()

  expect(presses[0]).toMatchObject({ promoCode: "EARLY10", attempt: { quotedPriceCents: 15_000 } })
  expect(presses[1].attempt).toEqual({ ...presses[0].attempt, quotedPriceCents: 40_000 })
  expect(presses[1]).not.toHaveProperty("promoCode")
  expect(await screen.findByRole("link", { name: "Open that booking" })).toHaveAttribute("href", "/bookings/booking-1")
})
