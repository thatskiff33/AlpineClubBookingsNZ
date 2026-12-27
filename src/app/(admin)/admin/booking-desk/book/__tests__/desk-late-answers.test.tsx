// @vitest-environment jsdom

/*
  ALP-1134: one member's choices never reach the next member's booking, and an
  answer that lands after the officer has moved on never moves the page they are
  on now. A refused Confirm or draft is told by the booking it was for, and one
  that saved still opens the booking.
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
const CHILD = { ...VISITOR, firstName: "Sam", ageTier: "CHILD" }

const push = vi.hoisted(() => vi.fn())
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, refresh: vi.fn() }),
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
    selected,
    onSelect,
    onClear,
  }: {
    selected: { firstName: string; lastName: string } | null
    onSelect: (member: (typeof MEMBERS)[number]) => void
    onClear: () => void
  }) => (
    <>
      <p data-testid="booking-owner">{selected ? `${selected.firstName} ${selected.lastName}` : "nobody"}</p>
      <button onClick={onClear}>Change member</button>
      {MEMBERS.map((member) => (
        <button key={member.id} onClick={() => onSelect(member)}>
          Pick {member.firstName}
        </button>
      ))}
    </>
  ),
}))

const LODGES = [
  { id: "lodge-a", name: "Lodge A" },
  { id: "lodge-b", name: "Lodge B" },
]
let lodges: typeof LODGES
vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({ lodges, loading: false, failed: false, forbidden: false, reload: vi.fn() }),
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
      <button onClick={() => void onDateSelect("2026-08-20", "2026-08-22")}>Two later nights</button>
      <button onClick={() => void onDateSelect("2026-06-10", "2026-06-12")}>Two past nights</button>
    </>
  ),
}))

vi.mock("@/components/guest-form", () => ({
  GuestForm: ({ onGuestsChange }: { onGuestsChange: (guests: unknown[]) => void }) => (
    <>
      <button onClick={() => onGuestsChange([VISITOR])}>One visitor</button>
      <button onClick={() => onGuestsChange([CHILD])}>One child</button>
    </>
  ),
}))

vi.mock("@/components/promo-code-input", () => ({
  PromoCodeInput: () => null,
}))

import AdminBookPage from "@/app/(admin)/admin/booking-desk/book/page"
import {
  CREATE_UNCONFIRMED,
  DATES_NOT_CHECKED,
  DRAFT_UNCONFIRMED,
} from "@/app/(admin)/admin/booking-desk/book/_lib/booking-create-refusals"
import { BOOKING_ATTEMPT_DIFFERENT_CODE, differentAttemptMessage } from "@/lib/booking-create-attempt"
import {
  DEPENDANT_IDENTITY_DECLARATION_INVALID_CODE,
  DEPENDANT_IDENTITY_UNANSWERABLE_MESSAGE,
  DEPENDANT_IDENTITY_UNRESOLVED_CODE,
} from "@/lib/booking-dependant-identity"
import { STAY_CHECK_RATE_LIMITED } from "@/lib/stay-check-refusal-copy"

interface Press {
  forMemberId: string
  draft?: boolean
  paymentMethod?: string
  memberReviewJustification?: string
  notifyMember?: boolean
  confirmOverCapacity?: boolean
  attempt: { key: string }
}

// Each answer is a factory: a Response body can be read once.
const reply = (body: unknown, status: number) => () => Response.json(body, { status })
const refused = (error: string, code?: string, more: object = {}) => reply({ error, code, ...more }, 409)
const lost = (): Response => {
  throw new TypeError("Failed to fetch")
}
const OVER_CAPACITY = refused("The target nights are over lodge capacity.", "OVER_CAPACITY_CONFIRM_REQUIRED", {
  nightDetails: [{ date: "2026-08-10", availableBeds: -1 }],
})
const NEEDS_REASON = refused("No adult member is staying.", "ADULT_MEMBER_HOSTING_CONFIRM_REQUIRED")
const DEPENDANT = refused("A guest has the same name as a dependant.", DEPENDANT_IDENTITY_UNRESOLVED_CODE)
const BAD_DECLARATION = refused("That answer no longer fits.", DEPENDANT_IDENTITY_DECLARATION_INVALID_CODE)
const DIFFERENT = differentAttemptMessage("PENDING", "3 Aug 2026 to 5 Aug 2026", "Alex Member")

let internetBanking: boolean
let answers: Array<() => Response>
let presses: Press[]
let familyReads: string[]
let familyFails: boolean
let datesFail: boolean
/** While set, what the check for free beds answers instead of 20 free of 30. */
let datesAnswer: (() => Response) | null
/** While set, the next answer at that address waits for its release. */
let held: { address: string; until: Promise<void> } | null

function holdNext(address: string) {
  let release = () => {}
  held = { address, until: new Promise<void>((resolve) => (release = resolve)) }
  return () => act(async () => release())
}

const CREATE = "/api/bookings?"
const CONTACT = "/api/admin/bookings/non-member-contact"
const KNOWN_CONTACT = {
  id: "contact-1",
  firstName: "Rita",
  lastName: "Repeat",
  email: "rita@example.test",
  isPlaceholderEmail: false,
  role: "NON_MEMBER",
  phoneNumber: null,
  bookingCount: 2,
}

beforeEach(() => {
  lodges = LODGES
  internetBanking = false
  answers = []
  presses = []
  familyReads = []
  familyFails = false
  datesFail = false
  datesAnswer = null
  held = null
  vi.stubGlobal(
    "fetch",
    // Ignores the abort signal on purpose: the page must not rely on it.
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const creates = /\/api\/bookings$/.test(url)
      if (creates) presses.push(JSON.parse(String(init?.body)) as Press)
      if (url.includes("/eligible-family")) familyReads.push(url)
      if (held && (creates ? CREATE : url).includes(held.address)) {
        const { until } = held
        held = null
        await until
      }
      if (creates) return (answers.shift() ?? reply({ id: "booking-new" }, 201))()
      if (url.includes("/api/admin/bookings/eligible-family")) {
        return familyFails
          ? Response.json({ error: "Failed" }, { status: 500 })
          : Response.json({ familyMembers: [], ownDependants: [] })
      }
      if (url.includes(CONTACT)) {
        if (init?.method !== "POST") return Response.json({ contacts: [KNOWN_CONTACT] })
        const asked = JSON.parse(String(init.body)) as { useExistingContactId?: string; firstName: string; lastName: string }
        return asked.useExistingContactId
          ? Response.json({ contact: KNOWN_CONTACT, reused: true })
          : Response.json({ contact: { ...KNOWN_CONTACT, ...asked, id: "contact-new" }, reused: false }, { status: 201 })
      }
      if (url.includes("/api/availability/check")) {
        if (datesFail) return lost()
        if (datesAnswer) return datesAnswer()
        return Response.json({ minAvailable: 20, lodgeCapacity: 30, nightDetails: [{ occupiedBeds: 10, availableBeds: 20 }] })
      }
      if (url.includes("/api/payments/options")) {
        return Response.json({ methods: { internetBanking: { enabled: internetBanking } } })
      }
      if (url.includes("/api/bookings/quote")) {
        return Response.json({
          guests: [{ ageTier: "ADULT", isMember: false, nights: 2, priceCents: 24_000 }],
          totalPriceCents: 24_000,
          availableCreditCents: 0,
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

type Button = "Confirm Booking" | "Save as Draft"

const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }))
const datesStep = () => screen.findByRole("button", { name: "Two nights" })
const guestsStep = () => screen.findByRole("button", { name: "One visitor" })
const reviewStep = () => screen.findByRole("heading", { name: "Booking Summary" })
const banner = () => document.getElementById("admin-book-action-error")

async function reachReview(member = "Alex", guest = "One visitor") {
  await click(`Pick ${member}`)
  await click("Two nights")
  await click(guest)
  await click("Continue")
  await reviewStep()
}

/** Presses the button and waits until the request has left. */
async function press(button: Button = "Confirm Booking", email = "Create without emailing") {
  const sent = presses.length
  await click(button)
  if (button === "Confirm Booking") await click(email)
  await waitFor(() => expect(presses).toHaveLength(sent + 1))
}

/** Alex's booking is pressed, and its answer is held until `release`. */
async function pressAndHold(answer: () => Response, button: Button = "Confirm Booking") {
  answers = [answer]
  render(<AdminBookPage />)
  await reachReview()
  const release = holdNext(CREATE)
  await press(button)
  return release
}

function expectNoQuestionOpen() {
  expect(screen.queryByText("Some nights are over lodge capacity")).not.toBeInTheDocument()
  expect(screen.queryByText("No adult member is staying with these guests")).not.toBeInTheDocument()
}

describe("the next member's booking", () => {
  it("starts on Card, whatever the last member was to pay by", async () => {
    internetBanking = true
    render(<AdminBookPage />)
    await reachReview()
    await click(/^Internet Banking/)
    expect(screen.getByRole("button", { name: /^Internet Banking/ })).toHaveAttribute("aria-pressed", "true")
    await reachReview("Bo")
    expect(screen.getByRole("button", { name: /^Card/ })).toHaveAttribute("aria-pressed", "true")
    await press()
    expect(presses[0]).toMatchObject({ forMemberId: "member-2", paymentMethod: "stripe" })
  })

  it("starts with no reason for booking without an adult", async () => {
    render(<AdminBookPage />)
    await reachReview("Alex", "One child")
    const reason = () => screen.getByLabelText(/Reason for booking without an adult/)
    fireEvent.change(reason(), { target: { value: "Alex's aunt is at the next lodge." } })
    await reachReview("Bo", "One child")
    expect(reason()).toHaveValue("")
    await press()
    expect(presses[0].forMemberId).toBe("member-2")
    expect(presses[0]).not.toHaveProperty("memberReviewJustification")
  })
})

describe("an availability answer for dates since cleared", () => {
  it("leaves the officer choosing dates", async () => {
    render(<AdminBookPage />)
    await click("Pick Alex")
    fireEvent.click(await screen.findByRole("checkbox", { name: /Record a past stay/ }))
    const release = holdNext("/api/availability/check")
    await click("Two past nights")
    fireEvent.click(screen.getByRole("checkbox", { name: /Record a past stay/ }))
    await release()
    expect(await datesStep()).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "One visitor" })).not.toBeInTheDocument()

    // The next choice of dates is checked and moves on as usual.
    await click("Two nights")
    expect(await guestsStep()).toBeInTheDocument()
    expect(screen.getByText(/10 Aug 2026.*12 Aug 2026.*2 nights/)).toBeInTheDocument()
  })
})

const ABOUT_BOOKING =
  "The page has changed since you tried to make a booking for Alex Member, 10 Aug 2026 to 12 Aug 2026 at Lodge A, and its buttons act on what it shows now. About that booking: "
const ABOUT_DRAFT =
  "The page has changed since you tried to save a draft for Alex Member, 10 Aug 2026 to 12 Aug 2026 at Lodge A, and its buttons act on what it shows now. About that draft: "

describe("a refusal that lands on the next member's booking", () => {
  it.each<[string, Button, () => Response, string]>([
    ["over capacity", "Confirm Booking", OVER_CAPACITY, `${ABOUT_BOOKING}The target nights are over lodge capacity.`],
    ["a reason needed", "Confirm Booking", NEEDS_REASON, `${ABOUT_BOOKING}No adult member is staying.`],
    ["a reason needed", "Save as Draft", NEEDS_REASON, `${ABOUT_DRAFT}No adult member is staying.`],
    ["a dependant's name", "Confirm Booking", DEPENDANT, `${ABOUT_BOOKING}A guest has the same name as a dependant.`],
    ["a dependant's name", "Save as Draft", DEPENDANT, `${ABOUT_DRAFT}A guest has the same name as a dependant.`],
    ["a stale answer", "Confirm Booking", BAD_DECLARATION, `${ABOUT_BOOKING}That answer no longer fits.`],
    ["a plain refusal", "Confirm Booking", refused("Not this weekend."), `${ABOUT_BOOKING}Not this weekend.`],
    ["a lost reply", "Confirm Booking", lost, `${ABOUT_BOOKING}${CREATE_UNCONFIRMED}`],
    ["a lost reply", "Save as Draft", lost, `${ABOUT_DRAFT}${DRAFT_UNCONFIRMED}`],
  ])("%s after %s names the booking it was for and moves nothing", async (_name, button, answer, message) => {
    const release = await pressAndHold(answer, button)
    await reachReview("Bo")
    const reads = familyReads.length
    await release()
    await waitFor(() => expect(banner()?.textContent).toBe(message))
    expectNoQuestionOpen()
    expect(await reviewStep()).toBeInTheDocument()
    expect(familyReads).toHaveLength(reads)
    // Bo's own booking can go now.
    await press()
    expect(presses[1].forMemberId).toBe("member-2")
  })

  it("still opens the booking an earlier press made", async () => {
    const release = await pressAndHold(refused(DIFFERENT, BOOKING_ATTEMPT_DIFFERENT_CODE, { bookingId: "booking-1" }))
    await click("Pick Bo")
    await release()
    await waitFor(() => expect(banner()).toHaveTextContent(`${ABOUT_BOOKING}${DIFFERENT}`))
    expect(screen.getByRole("link", { name: "Open that booking" })).toHaveAttribute("href", "/bookings/booking-1")
  })

  it("keeps the key, so Bo's Confirm still finds a booking the first press made", async () => {
    const release = await pressAndHold(lost)
    await reachReview("Bo")
    await release()
    await press()
    expect(presses[1].attempt.key).toBe(presses[0].attempt.key)
  })
})

describe("a refusal that lands after the same member's booking changed", () => {
  it("does not move the officer off the dates of another lodge", async () => {
    const release = await pressAndHold(DEPENDANT)
    await click("Back")
    await click("Back")
    await click("Move to Lodge B")
    await release()
    await waitFor(() => expect(banner()).toHaveTextContent(ABOUT_BOOKING.trim()))
    expect(await datesStep()).toBeInTheDocument()
  })

  it("does not open the guests step once the officer has gone back to the dates", async () => {
    const release = await pressAndHold(DEPENDANT)
    await click("Back")
    await click("Back")
    await release()
    await waitFor(() => expect(banner()).toHaveTextContent(ABOUT_BOOKING.trim()))
    expect(await datesStep()).toBeInTheDocument()
  })

  it("does not say the panel is there once the officer has gone back to the guests", async () => {
    const release = await pressAndHold(OVER_CAPACITY)
    await click("Back")
    await release()
    await waitFor(() => expect(banner()).toHaveTextContent(ABOUT_BOOKING.trim()))
    await click("Continue")
    await reviewStep()
    expectNoQuestionOpen()
  })

  it("opens nothing over changed guests", async () => {
    const release = await pressAndHold(NEEDS_REASON)
    await click("Back")
    await click("One child")
    await click("Continue")
    await reviewStep()
    await release()
    await waitFor(() => expect(banner()).toHaveTextContent(ABOUT_BOOKING.trim()))
    expectNoQuestionOpen()
  })

  it("leaves the lodge out at a club with one", async () => {
    lodges = [LODGES[0]]
    const release = await pressAndHold(refused("Not this weekend."))
    await click("Pick Bo")
    await release()
    await waitFor(() =>
      expect(banner()?.textContent).toBe(`${ABOUT_BOOKING.replace(" at Lodge A", "")}Not this weekend.`),
    )
  })
})

describe("a late success", () => {
  it.each<Button>(["Confirm Booking", "Save as Draft"])("after %s still opens the booking that was made", async (button) => {
    const release = await pressAndHold(reply({ id: "booking-1" }, 201), button)
    await click("Pick Bo")
    expect(push).not.toHaveBeenCalled()
    await release()
    await waitFor(() => expect(push).toHaveBeenCalledExactlyOnceWith("/bookings/booking-1"))
  })
})

describe("a refusal for the booking on the page", () => {
  it("asks about over capacity, and the second press carries the email choice", async () => {
    answers = [OVER_CAPACITY]
    render(<AdminBookPage />)
    await reachReview()
    await press("Confirm Booking", "Create without emailing")
    await click("Confirm over-capacity and create")
    await waitFor(() => expect(presses).toHaveLength(2))
    expect(presses[1]).toMatchObject({ confirmOverCapacity: true, notifyMember: false })
    expect(presses[1].attempt.key).toBe(presses[0].attempt.key)
  })

  it("takes the last refusal's link away with it", async () => {
    answers = [refused(DIFFERENT, BOOKING_ATTEMPT_DIFFERENT_CODE, { bookingId: "booking-1" }), DEPENDANT]
    render(<AdminBookPage />)
    await reachReview()
    await press()
    expect(await screen.findByRole("link", { name: "Open that booking" })).toBeInTheDocument()
    await press()
    await waitFor(() => expect(banner()).toHaveTextContent(DEPENDANT_IDENTITY_UNANSWERABLE_MESSAGE))
    expect(screen.queryByRole("link", { name: "Open that booking" })).not.toBeInTheDocument()
  })

  it("still says the dependant question could not load after the same member's guests changed", async () => {
    answers = [DEPENDANT]
    render(<AdminBookPage />)
    await reachReview()
    const release = holdNext("/eligible-family")
    await press()
    await click("One child")
    familyFails = true
    await release()
    await waitFor(() => expect(banner()).toHaveTextContent(DEPENDANT_IDENTITY_UNANSWERABLE_MESSAGE))
  })

  it("says nothing more about a dependant once the officer has moved to another member", async () => {
    answers = [DEPENDANT]
    render(<AdminBookPage />)
    await reachReview()
    const release = holdNext("/eligible-family")
    await press()
    await waitFor(() => expect(banner()).toHaveTextContent("A guest has the same name as a dependant."))
    expect(await guestsStep()).toBeInTheDocument()
    await click("Pick Bo")
    await release()
    expect(document.body).not.toHaveTextContent(DEPENDANT_IDENTITY_UNANSWERABLE_MESSAGE)
  })
})

describe("a dropped connection while the dates are checked", () => {
  it("says so, and the same dates can be chosen again", async () => {
    render(<AdminBookPage />)
    await click("Pick Alex")
    datesFail = true
    await click("Two nights")
    await waitFor(() => expect(banner()).toHaveTextContent(DATES_NOT_CHECKED))
    expect(await datesStep()).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "One visitor" })).not.toBeInTheDocument()
    datesFail = false
    await click("Two nights")
    expect(await guestsStep()).toBeInTheDocument()
    expect(banner()).toBeEmptyDOMElement()
  })

  it("says nothing about dates the officer has since left", async () => {
    render(<AdminBookPage />)
    await click("Pick Alex")
    datesFail = true
    const release = holdNext("/api/availability/check")
    await click("Two nights")
    await click("Pick Bo")
    await release()
    expect(banner()).toBeEmptyDOMElement()
  })
})

const FAULT = reply({ error: "Internal server error" }, 500)
const OVER_LIMIT = reply({ error: "Too many requests. Please try again later." }, 429)
const expectStillOnDates = async (says = DATES_NOT_CHECKED) => {
  await waitFor(() => expect(banner()?.textContent).toBe(says))
  expect(await datesStep()).toBeInTheDocument()
  expect(screen.queryByRole("button", { name: "One visitor" })).not.toBeInTheDocument()
}

describe("a refused check of the dates", () => {
  it.each<[string, () => Response, string?]>([
    ["a server fault", FAULT],
    ["too many requests", OVER_LIMIT, STAY_CHECK_RATE_LIMITED],
    ["a refusal", reply({ error: "This member cannot book the selected lodge." }, 403)],
    ["a proxy's error page", () => new Response("<html>Bad gateway</html>", { status: 502 })],
  ])("%s says so, and the same dates can be chosen again", async (_name, answer, says) => {
    render(<AdminBookPage />)
    await click("Pick Alex")
    datesAnswer = answer
    await click("Two nights")
    await expectStillOnDates(says)
    datesAnswer = null
    await click("Two nights")
    expect(await guestsStep()).toBeInTheDocument()
    expect(banner()).toBeEmptyDOMElement()
  })

  it("never leaves the last dates' free beds beside the new dates", async () => {
    const short = /This booking exceeds the 0 beds available for these dates/
    render(<AdminBookPage />)
    await click("Pick Alex")
    datesAnswer = reply({ minAvailable: 0, lodgeCapacity: 30, nightDetails: [] }, 200)
    await click("Two nights")
    await click("One visitor")
    expect(await screen.findByText(short)).toBeInTheDocument()
    await click("Back")
    datesAnswer = FAULT
    await click("Two later nights")
    await expectStillOnDates()
    expect(screen.queryByText(short)).not.toBeInTheDocument()

    // Once those dates are checked, the party is measured against their beds.
    datesAnswer = null
    await click("Two later nights")
    expect(await guestsStep()).toBeInTheDocument()
    expect(screen.queryByText(short)).not.toBeInTheDocument()
    await click("Continue")
    await reviewStep()
    expect(screen.getByRole("button", { name: "Save as Draft" })).toBeEnabled()
  })

  it.each<[string, () => Response, string?]>([
    ["a server fault", FAULT],
    ["too many requests", OVER_LIMIT, STAY_CHECK_RATE_LIMITED],
  ])("%s goes when unticking the past stay clears the dates it was about", async (_name, answer, says) => {
    render(<AdminBookPage />)
    await click("Pick Alex")
    const past = await screen.findByRole("checkbox", { name: /Record a past stay/ })
    fireEvent.click(past)
    datesAnswer = answer
    await click("Two past nights")
    await expectStillOnDates(says)
    fireEvent.click(past)
    expect(banner()).toBeEmptyDOMElement()
  })

  it("unticking the past stay keeps the warning that a booking may have been made", async () => {
    answers = [lost]
    render(<AdminBookPage />)
    await click("Pick Alex")
    fireEvent.click(await screen.findByRole("checkbox", { name: /Record a past stay/ }))
    await click("Two past nights")
    await click("One visitor")
    await click("Continue")
    await reviewStep()
    await press()
    await waitFor(() => expect(banner()).toHaveTextContent(CREATE_UNCONFIRMED))
    await click("Back")
    await click("Back")
    fireEvent.click(await screen.findByRole("checkbox", { name: /Record a past stay/ }))
    expect(banner()).toHaveTextContent(CREATE_UNCONFIRMED)
  })

  it("says nothing about dates the officer has since left", async () => {
    render(<AdminBookPage />)
    await click("Pick Alex")
    datesAnswer = FAULT
    const release = holdNext("/api/availability/check")
    await click("Two nights")
    await click("Pick Bo")
    await release()
    expect(banner()).toBeEmptyDOMElement()
  })

  it("drops an answer whose body arrives after the officer has moved to another member", async () => {
    let arrive: (body: unknown) => void = () => {}
    const late = Response.json({})
    const readBody = vi
      .spyOn(late, "json")
      .mockReturnValue(new Promise<unknown>((resolve) => (arrive = resolve)))
    render(<AdminBookPage />)
    await click("Pick Alex")
    datesAnswer = () => late
    await click("Two nights")
    await waitFor(() => expect(readBody).toHaveBeenCalled())
    await click("Pick Bo")
    await act(async () => arrive({ minAvailable: 0, lodgeCapacity: 30, nightDetails: [] }))
    expect(await datesStep()).toBeInTheDocument()
    expect(screen.queryByRole("button", { name: "One visitor" })).not.toBeInTheDocument()
  })
})

const LATE_CONTACT = "Robin Visitor was saved as a non-member contact"
const owner = () => screen.getByTestId("booking-owner")

async function fillContact() {
  await click("Non-member booking")
  fireEvent.change(await screen.findByLabelText("First name"), { target: { value: "Robin" } })
  fireEvent.change(screen.getByLabelText("Last name"), { target: { value: "Visitor" } })
  fireEvent.click(screen.getByRole("checkbox", { name: /No email address/ }))
}

describe("a non-member contact", () => {
  it("starts their booking when the officer is still on the form", async () => {
    render(<AdminBookPage />)
    await fillContact()
    await click("Create new & continue")
    await waitFor(() => expect(owner()).toHaveTextContent("Robin Visitor"))
    expect(await datesStep()).toBeInTheDocument()
    expect(screen.queryByText(LATE_CONTACT)).not.toBeInTheDocument()
  })

  it("made after the officer picked a member leaves that member's booking alone, and says it was made", async () => {
    render(<AdminBookPage />)
    await fillContact()
    const release = holdNext(CONTACT)
    await click("Create new & continue")
    await click("Existing member")
    await reachReview("Bo")
    await release()
    expect(await screen.findByText(LATE_CONTACT)).toBeInTheDocument()
    expect(owner()).toHaveTextContent("Bo Other")
    expect(await reviewStep()).toBeInTheDocument()
    await press()
    expect(presses[0].forMemberId).toBe("member-2")

    // Booking for a non-member after all takes the notice away.
    await click("Change member")
    await click("Non-member booking")
    expect(screen.getByText(LATE_CONTACT)).toBeInTheDocument()
    fireEvent.change(await screen.findByLabelText("Last name"), { target: { value: "Repeat" } })
    await click("Use existing")
    await waitFor(() => expect(owner()).toHaveTextContent("Rita Repeat"))
    expect(screen.queryByText(LATE_CONTACT)).not.toBeInTheDocument()
  })

  it("reused after the officer picked a member moves nothing and says nothing was made", async () => {
    render(<AdminBookPage />)
    await fillContact()
    const useExisting = await screen.findByRole("button", { name: "Use existing" })
    const release = holdNext(CONTACT)
    fireEvent.click(useExisting)
    await click("Existing member")
    await click("Pick Bo")
    await release()
    expect(owner()).toHaveTextContent("Bo Other")
    expect(screen.queryByText(/was saved as a non-member contact/)).not.toBeInTheDocument()
  })
})

describe("the buttons while an earlier booking is still being answered", () => {
  it.each<[Button, string, string]>([
    ["Confirm Booking", "Creating booking...", "Still waiting for an answer about the earlier booking for Alex Member."],
    ["Save as Draft", "Saving draft...", "Still waiting for an answer about the earlier draft for Alex Member."],
  ])("%s says it is busy only on the booking it was pressed for", async (button, busy, waiting) => {
    const release = await pressAndHold(refused("Not this weekend."), button)
    expect(await screen.findByRole("button", { name: busy })).toBeDisabled()
    expect(screen.queryByText(new RegExp(waiting))).not.toBeInTheDocument()
    const regions = screen.getAllByRole("status")

    await reachReview("Bo")
    expect(screen.queryByRole("button", { name: busy })).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Confirm Booking" })).toBeDisabled()
    expect(screen.getByRole("button", { name: "Save as Draft" })).toBeDisabled()
    const words = screen.getByText(new RegExp(waiting))
    // Said in a region the page already had, or a screen reader may miss it.
    expect(regions.some((region) => region.contains(words))).toBe(true)

    await release()
    await waitFor(() => expect(screen.getByRole("button", { name: "Confirm Booking" })).toBeEnabled())
    expect(screen.getByRole("button", { name: "Save as Draft" })).toBeEnabled()
    expect(screen.queryByText(new RegExp(waiting))).not.toBeInTheDocument()
  })
})
