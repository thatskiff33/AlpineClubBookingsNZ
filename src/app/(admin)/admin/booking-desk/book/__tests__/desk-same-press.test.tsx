// @vitest-environment jsdom

/*
  ALP-1093 (`INV-PAY-182`): the booking desk sends one key with every Confirm and
  draft press until the server has answered for it, so a press after a lost reply
  finds the first booking. The server half is
  `booking-create-same-press.realdb.test.ts`.
*/

import "@testing-library/jest-dom/vitest"
import { useEffect } from "react"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MEMBERS = [
  { id: "member-1", firstName: "Alex", lastName: "Member", email: "alex@example.test", ageTier: "ADULT" },
  { id: "member-2", firstName: "Bo", lastName: "Other", email: "bo@example.test", ageTier: "ADULT" },
]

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
  MemberPicker: ({
    onSelect,
    onClear,
  }: {
    onSelect: (member: (typeof MEMBERS)[number]) => void
    onClear: () => void
  }) => (
    <>
      <button onClick={onClear}>Clear member</button>
      {MEMBERS.map((member) => (
        <button key={member.id} onClick={() => onSelect(member)}>
          Pick {member.firstName}
        </button>
      ))}
    </>
  ),
}))

vi.mock("@/components/admin/non-member-contact-form", () => ({
  NonMemberContactForm: () => null,
}))

vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({
    lodges: [{ id: "lodge-a", name: "Lodge A" }],
    loading: false,
    failed: false,
    forbidden: false,
    reload: vi.fn(),
  }),
  LodgeSelect: ({
    value,
    onChange,
  }: {
    value: string | null
    onChange: (lodgeId: string | null) => void
  }) => {
    useEffect(() => {
      if (value === null) onChange("lodge-a")
    }, [onChange, value])
    return <div data-testid="lodge-select" />
  },
}))

vi.mock("@/components/booking-calendar", () => ({
  BookingCalendar: ({
    onDateSelect,
  }: {
    onDateSelect: (checkIn: string, checkOut: string) => Promise<void>
  }) => (
    <button type="button" onClick={() => void onDateSelect("2026-08-10", "2026-08-12")}>
      Choose dates
    </button>
  ),
}))

vi.mock("@/components/guest-form", () => ({
  GuestForm: ({
    onGuestsChange,
  }: {
    onGuestsChange: (guests: unknown[]) => void
  }) => (
    <button
      type="button"
      onClick={() =>
        onGuestsChange([
          { firstName: "Robin", lastName: "Visitor", ageTier: "ADULT", isMember: false },
        ])
      }
    >
      Add a visitor
    </button>
  ),
}))

vi.mock("@/components/promo-code-input", () => ({
  PromoCodeInput: () => null,
}))

import AdminBookPage from "@/app/(admin)/admin/booking-desk/book/page"
import {
  CREATE_SERVER_UNCONFIRMED,
  CREATE_UNCONFIRMED,
  DRAFT_SERVER_UNCONFIRMED,
} from "@/app/(admin)/admin/booking-desk/book/_lib/booking-create-refusals"
import {
  BOOKING_ATTEMPT_DIFFERENT_CODE,
  BOOKING_ATTEMPT_ENDED_CODE,
  BOOKING_CREATE_CONTENDED_CODE,
  differentAttemptMessage,
  endedAttemptMessage,
} from "@/lib/booking-create-attempt"
import { TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response"

interface Press {
  forMemberId?: string
  draft?: boolean
  notifyMember?: boolean
  adultMemberHostingReason?: string
  attempt: { key: string; quotedPriceCents: number; useCredit: boolean }
}

const QUOTE = {
  guests: [{ ageTier: "ADULT", isMember: false, nights: 2, priceCents: 24_000 }],
  totalPriceCents: 24_000,
  availableCreditCents: 0,
}
const DIFFERENT = differentAttemptMessage("PENDING", "10 Aug 2026 to 12 Aug 2026", "Alex Member")

// Each answer is a factory: a Response body can be read once.
const lost = (): Response => {
  throw new TypeError("Failed to fetch")
}
const reply = (body: unknown, status: number) => () => Response.json(body, { status })
const busy = reply({ error: TRANSACTION_CONTENDED_MESSAGE, code: BOOKING_CREATE_CONTENDED_CODE }, 503)
const different = reply({ error: DIFFERENT, code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-1" }, 409)

let answers: Array<() => Response>
let presses: Press[]

beforeEach(() => {
  answers = []
  presses = []
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (/\/api\/bookings(\?.*)?$/.test(url)) {
        presses.push(JSON.parse(String(init?.body)) as Press)
        return (answers.shift() ?? reply({ id: "booking-new" }, 201))()
      }
      if (url.includes("/api/admin/bookings/eligible-family")) {
        return Response.json({ familyMembers: [], ownDependants: [] })
      }
      if (url.includes("/api/availability/check")) {
        return Response.json({ minAvailable: 20, lodgeCapacity: 30, nightDetails: [{ occupiedBeds: 10, availableBeds: 20 }] })
      }
      if (url.includes("/api/payments/options")) {
        return Response.json({ methods: { internetBanking: { enabled: false } } })
      }
      if (url.includes("/api/bookings/quote")) return Response.json(QUOTE)
      return Response.json({})
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function reachReviewStep(member = "Alex") {
  fireEvent.click(await screen.findByRole("button", { name: `Pick ${member}` }))
  fireEvent.click(await screen.findByRole("button", { name: "Choose dates" }))
  fireEvent.click(await screen.findByRole("button", { name: "Add a visitor" }))
  fireEvent.click(screen.getByRole("button", { name: "Continue" }))
  await screen.findByRole("button", { name: "Confirm Booking" })
}

/** Presses the button and waits until the request has left. */
async function press(button: "Confirm Booking" | "Save as Draft" = "Confirm Booking") {
  const sent = presses.length
  fireEvent.click(await screen.findByRole("button", { name: button }))
  if (button === "Confirm Booking") {
    fireEvent.click(await screen.findByRole("button", { name: "Create without emailing" }))
  }
  await waitFor(() => expect(presses).toHaveLength(sent + 1))
}

const alertElement = () => document.getElementById("admin-book-action-error")
const alertSays = (text: string) => waitFor(() => expect(alertElement()).toHaveTextContent(text))
const keys = () => presses.map((sent) => sent.attempt.key)

describe("the booking desk's key", () => {
  it("goes with the price and credit choice on the page", async () => {
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    expect(presses[0].attempt).toEqual({
      key: expect.stringMatching(/^[0-9a-f-]{36}$/),
      quotedPriceCents: 24_000,
      useCredit: false,
    })
  })

  it.each<[string, () => Response, string]>([
    ["a lost reply", lost, CREATE_UNCONFIRMED],
    ["the busy 503", busy, TRANSACTION_CONTENDED_MESSAGE],
    ["a server fault", reply({ error: "Failed to create booking" }, 500), CREATE_SERVER_UNCONFIRMED],
    ["too many requests", reply({ error: "Too many requests" }, 429), "Too many requests"],
    ["any other refusal", reply({ error: "Not this weekend." }, 409), "Not this weekend."],
  ])("survives %s", async (_name, answer, message) => {
    answers = [answer]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    await alertSays(message)
    await press()
    expect(new Set(keys()).size).toBe(1)
  })

  it("survives a change of member and of button", async () => {
    answers = [lost, lost]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    await alertSays(CREATE_UNCONFIRMED)

    fireEvent.click(screen.getByRole("button", { name: "Clear member" }))
    await reachReviewStep("Bo")
    await press()
    await alertSays(CREATE_UNCONFIRMED)
    await press("Save as Draft")

    expect(presses.map((sent) => sent.forMemberId)).toEqual(["member-1", "member-2", "member-2"])
    expect(new Set(keys()).size).toBe(1)
  })

  it("is finished once the earlier press is refused as different, and the page opens that booking", async () => {
    answers = [lost, different]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    await alertSays(CREATE_UNCONFIRMED)
    await press()
    await alertSays(DIFFERENT)
    expect(screen.getByRole("link", { name: "Open that booking" })).toHaveAttribute("href", "/bookings/booking-1")
    await press()

    const [first, second, third] = keys()
    expect(second).toBe(first)
    expect(third).not.toBe(first)
  })

  it("says whose booking it found, not the member picked now", async () => {
    answers = [lost, different]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    await alertSays(CREATE_UNCONFIRMED)
    fireEvent.click(screen.getByRole("button", { name: "Clear member" }))
    await reachReviewStep("Bo")
    await press()
    await alertSays("An earlier press on this page already made a booking in Alex Member's name for 10 Aug 2026 to 12 Aug 2026.")
  })

  it("is left out over plain HTTP, where the browser cannot make one, and the press still goes", async () => {
    vi.stubGlobal("crypto", {})
    answers = [reply({ error: "Not this weekend." }, 409)]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    expect(presses[0]).not.toHaveProperty("attempt")
    await alertSays("Not this weekend.")
    expect(screen.getByRole("button", { name: "Confirm Booking" })).toBeEnabled()
  })

  it("offers no booking to open when the earlier one was removed", async () => {
    answers = [reply({ error: endedAttemptMessage("removed"), code: BOOKING_ATTEMPT_ENDED_CODE, bookingId: null }, 409)]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    await alertSays(endedAttemptMessage("removed"))
    expect(screen.queryByRole("link", { name: "Open that booking" })).not.toBeInTheDocument()
  })
})

describe("the officer's reason for a stay with no adult member (#2364)", () => {
  const needsReason = reply({ error: "No adult member is staying.", code: "ADULT_MEMBER_HOSTING_CONFIRM_REQUIRED" }, 409)

  it.each([
    ["Confirm Booking", "Record the reason and create", { notifyMember: false }],
    ["Save as Draft", "Record the reason and save the draft", { draft: true }],
  ] as const)("goes with the second %s press, under the same key", async (button, record, sentToo) => {
    answers = [needsReason]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press(button)
    fireEvent.change(await screen.findByLabelText(/reason/i), { target: { value: " Known to the club " } })
    fireEvent.click(screen.getByRole("button", { name: record }))
    await waitFor(() => expect(presses).toHaveLength(2))

    expect(presses[0]).not.toHaveProperty("adultMemberHostingReason")
    expect(presses[1]).toMatchObject({ ...sentToo, adultMemberHostingReason: "Known to the club" })
    expect(new Set(keys()).size).toBe(1)
  })
})

describe("a busy 503 after an unanswered press", () => {
  it.each([
    ["Confirm Booking", CREATE_SERVER_UNCONFIRMED],
    ["Save as Draft", DRAFT_SERVER_UNCONFIRMED],
  ] as const)("%s never says nothing was saved", async (button, unconfirmed) => {
    answers = [lost, busy]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    await alertSays(CREATE_UNCONFIRMED)
    await press(button)
    await alertSays(unconfirmed)
    expect(alertElement()).not.toHaveTextContent(TRANSACTION_CONTENDED_MESSAGE)
  })

  it("leaves another worded 503 alone: it never says nothing was saved", async () => {
    const XERO = "We could not check the Xero lock date. Reconnect Xero, then try again."
    answers = [lost, reply({ error: XERO, code: "XERO_LOCK_DATE_CHECK_FAILED" }, 503)]
    render(<AdminBookPage />)
    await reachReviewStep()
    await press()
    await alertSays(CREATE_UNCONFIRMED)
    await press()
    await alertSays(XERO)
  })
})
