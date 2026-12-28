// @vitest-environment jsdom

/*
  ALP-1163: the member presses Confirm, Save as Draft or Join Waitlist, then goes
  back and changes the booking before the server answers. The answer is told as
  being about the booking they pressed for, and never moves, warns about or sends
  the one now on the page. A booking that WAS made still opens.
*/

import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MEMBER = { firstName: "Alex", lastName: "Member", ageTier: "ADULT", isMember: true, memberId: "member-1" }
const VISITOR = { firstName: "Robin", lastName: "Visitor", ageTier: "ADULT", isMember: false }

const push = vi.hoisted(() => vi.fn())
const address = vi.hoisted(() => ({ query: "" }))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(address.query),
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
      <button aria-pressed={false} onClick={() => onDateSelect("2026-08-10", "2026-08-13")}>
        Three nights
      </button>
    </>
  ),
}))
vi.mock("@/components/guest-form", () => ({
  GuestForm: ({ onGuestsChange }: { onGuestsChange: (guests: unknown[]) => void }) => (
    <>
      <button onClick={() => onGuestsChange([MEMBER])}>One guest</button>
      <button onClick={() => onGuestsChange([MEMBER, VISITOR])}>Two guests</button>
      <input aria-label="First name" />
      <select aria-label="Age" />
      <input aria-label="Date In" type="date" />
      <div role="listbox">
        <div role="option" aria-selected={false} aria-label="An open choice" tabIndex={-1} />
      </div>
    </>
  ),
}))
vi.mock("@/components/time-picker", () => ({ TimePicker: () => null }))
vi.mock("@/components/stripe/BookingPaymentWrapper", () => ({
  default: ({ bookingId, amountCents }: { bookingId: string; amountCents: number }) => (
    <p>
      Pay {amountCents} for {bookingId}
    </p>
  ),
}))
const toastInfo = vi.hoisted(() => vi.fn())
vi.mock("sonner", () => ({ toast: { info: toastInfo } }))

import BookPage from "@/app/(authenticated)/book/page"
import { BOOKING_ATTEMPT_DIFFERENT_CODE, BOOKING_CREATE_CONTENDED_CODE } from "@/lib/booking-create-attempt"
import { DEPENDANT_IDENTITY_UNRESOLVED_CODE } from "@/lib/booking-dependant-identity"

const NIGHT_CENTS = 10_000

interface Sent {
  guests: unknown[]
  checkIn: string
  checkOut: string
  waitlist?: boolean
  attempt: { key: string }
}

/** Every create, draft and waitlist press the server was sent. */
let sent: Sent[]
/** What each press is answered with, in turn. */
let answers: Array<() => Response>
let quoteAnswers: Array<() => Response>
/** While one names an address, the next request there waits for its `release`. */
let holding: Array<{ address: string; until: Promise<void> }>

/** Hold the next request to `address`, and answer it even when the page has dropped it. */
function holdNext(address: string) {
  let release = () => {}
  const until = new Promise<void>((resolve) => {
    release = resolve
  })
  holding.push({ address, until })
  return () => act(async () => release())
}

const nightsOf = (stay: { checkIn: string; checkOut: string }) =>
  Number(stay.checkOut.slice(-2)) - Number(stay.checkIn.slice(-2))

beforeEach(() => {
  address.query = ""
  sent = []
  answers = []
  quoteAnswers = []
  holding = []
  window.sessionStorage.clear()
  vi.stubGlobal("scrollTo", vi.fn())
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      const isPress = url === "/api/bookings" && init?.method === "POST"
      if (isPress) sent.push(JSON.parse(String(init.body)))
      const held = holding.findIndex(({ address }) => (address === "/api/bookings" ? isPress : url.includes(address)))
      if (held >= 0) await holding.splice(held, 1)[0].until
      if (isPress) return answers.shift()!()
      if (url.includes("/api/lodges")) {
        return Response.json({ lodges: [{ id: "lodge-1", name: "Alpine Lodge", active: true }] })
      }
      if (url.includes("/api/bookings/quote")) {
        const refusal = quoteAnswers.shift()
        if (refusal) return refusal()
        const quote = JSON.parse(String(init?.body)) as Sent
        const nights = nightsOf(quote)
        return Response.json({
          guests: quote.guests.map(() => ({ ageTier: "ADULT", isMember: true, nights, priceCents: nights * NIGHT_CENTS })),
          totalPriceCents: quote.guests.length * nights * NIGHT_CENTS,
          availableCreditCents: 0,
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
      if (url.includes("/api/work-parties/wp-1")) {
        const join = { checkIn: "2026-08-10", checkOut: "2026-08-12" }
        return Response.json({ workParty: { id: "wp-1", name: "Spring Working Bee", lodgeId: null, join } })
      }
      if (url.includes("/api/work-parties/active")) return Response.json({ events: [] })
      if (url.includes("/api/promo-codes/available")) return Response.json([])
      return Response.json({}, { status: 404 })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

const press = async (name: string) => fireEvent.click(await screen.findByRole("button", { name }))
const button = (name: string) => screen.queryByRole("button", { name })
const CONFIRM = "Continue to Payment"
const DRAFT = "Save as Draft"

/** One guest, two nights, and the review of them on the page. */
async function reachReview() {
  render(<BookPage />)
  await press("Two nights")
  await press("One guest")
  await press("Continue")
  await screen.findByText("Total")
}

/** The press is with the server, and the member has gone back and added a guest. */
async function pressThenAddGuest(name: string) {
  await reachReview()
  const release = holdNext("/api/bookings")
  await press(name)
  await waitFor(() => expect(sent).toHaveLength(1))
  await press("Back")
  await press("Two guests")
  return release
}

const full = () =>
  Response.json(
    { error: "The lodge is full.", code: "CAPACITY_EXCEEDED", canWaitlist: true, fullNights: ["2026-08-10"] },
    { status: 409 },
  )
const refused = (error: string, more: object = {}, status = 400) => () => Response.json({ error, ...more }, { status })
const saved = (status: string) => () => Response.json({ id: "booking-1", status, finalPriceCents: 20_000 }, { status: 201 })

const EARLIER = "Alex Member, 10 Aug 2026 to 12 Aug 2026"
const NOT_PART_OF_IT =
  "Anything you changed on the page after that is not part of it. To change it, choose Edit Booking on its own page. If that is not offered there, cancel it and book again, or contact the club."
const earlierNotice = () => screen.queryByRole("group", { name: "About your earlier booking" })
/** The one assertive box, which is about the booking on the page. */
const errorBox = () => screen.getByRole("alert")

function expectChangedPartyOnGuests() {
  expect(button("Continue")).toBeEnabled()
  expect(screen.queryByText("Total")).not.toBeInTheDocument()
  expect(errorBox()).toBeEmptyDOMElement()
}

describe("a refusal that arrives after the booking has changed (ALP-1163)", () => {
  it.each([
    [CONFIRM, "make a booking", "booking"],
    [DRAFT, "save a draft", "draft"],
  ])("is told as being about the earlier booking: %s", async (name, tried, it) => {
    const release = await pressThenAddGuest(name)
    answers.push(refused("Not this weekend."))
    await release()

    expect(earlierNotice()).toHaveTextContent(
      `The page has changed since you tried to ${tried} for ${EARLIER}, and its buttons act on what it shows now. About that ${it}: Not this weekend.`,
    )
    expect(earlierNotice()).toHaveFocus()
    expectChangedPartyOnGuests()

    // The changed booking goes on as if nothing had been said about it.
    await press("Continue")
    expect((await screen.findByText("Total")).parentElement).toHaveTextContent("$400.00")
    expect(button(CONFIRM)).toBeEnabled()
    expect(button(DRAFT)).toBeEnabled()
  })

  it.each([
    [CONFIRM, "your booking was created"],
    [DRAFT, "your draft was saved"],
  ])("says so when nobody knows whether the earlier one was made: %s", async (name, outcome) => {
    const release = await pressThenAddGuest(name)
    answers.push(() => new Response("<html>Bad gateway</html>", { status: 502 }))
    await release()
    expect(earlierNotice()).toHaveTextContent(EARLIER)
    expect(earlierNotice()).toHaveTextContent(outcome)
    expectChangedPartyOnGuests()
  })

  it("does not take the member off the dates to answer a question about the earlier party", async () => {
    await reachReview()
    const release = holdNext("/api/bookings")
    await press(CONFIRM)
    await press("Back")
    await press("Back")
    await screen.findByRole("button", { name: "Three nights" })
    answers.push(refused("Tell us who Sam is.", { code: DEPENDANT_IDENTITY_UNRESOLVED_CODE }))
    await release()
    expect(earlierNotice()).toHaveTextContent("Tell us who Sam is.")
    expect(button("Three nights")).toBeInTheDocument()
    expect(errorBox()).toBeEmptyDOMElement()
  })

  it("stands beside the changed booking's own refusal", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    quoteAnswers.push(refused("Robin cannot be priced."))
    await press("Continue")
    await waitFor(() => expect(errorBox()).toHaveTextContent("Robin cannot be priced."))
    answers.push(refused("Not this weekend."))
    await release()
    expect(earlierNotice()).toHaveTextContent("Not this weekend.")
    expect(errorBox()).toHaveTextContent("Robin cannot be priced.")
    expect(errorBox()).not.toHaveTextContent("Not this weekend.")
  })

  it.each(["First name", "Age", "Date In", "An open choice"])(
    "is read out, and leaves the member in the field they are filling in: %s",
    async (label) => {
      const release = await pressThenAddGuest(CONFIRM)
      act(() => screen.getByLabelText(label).focus())
      answers.push(refused("Not this weekend."))
      await release()
      expect(screen.getByLabelText(label)).toHaveFocus()
      expect(earlierNotice()!.parentElement).toHaveAttribute("role", "status")

      // It is above the step, so moving on brings them to it, once.
      await press("Continue")
      await screen.findByText("Total")
      await waitFor(() => expect(earlierNotice()).toHaveFocus())
    },
  )

  it("leaves a member choosing dates in the calendar", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    await press("Back")
    const day = await screen.findByRole("button", { name: "Three nights" })
    act(() => day.focus())
    answers.push(refused("Not this weekend."))
    await release()
    expect(day).toHaveFocus()
    expect(earlierNotice()).toHaveTextContent("Not this weekend.")
  })

  it("takes focus only once: a later step does not go back to it", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    answers.push(refused("Not this weekend."))
    await release()
    expect(earlierNotice()).toHaveFocus()
    act(() => earlierNotice()!.blur())
    await press("Continue")
    await screen.findByText("Total")
    // Focus moves a turn after the step is drawn, so let that turn pass.
    await act(async () => {})
    expect(earlierNotice()).not.toHaveFocus()
  })

  it("still offers the booking an earlier press made", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    answers.push(
      refused("That press booked another stay.", { code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-9" }, 409),
    )
    await release()
    expect(within(earlierNotice()!).getByRole("link")).toHaveAttribute("href", "/bookings/booking-9")
  })

  it("still names the earlier booking after a second change, which goes on as its own", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    answers.push(refused("Not this weekend."), saved("PAYMENT_PENDING"))
    await release()
    await press("Back")
    await press("Three nights")
    await press("Continue")
    expect((await screen.findByText("Total")).parentElement).toHaveTextContent("$600.00")
    expect(earlierNotice()).toHaveTextContent(`since you tried to make a booking for ${EARLIER}`)

    await press(CONFIRM)
    expect(await screen.findByText("Pay 60000 for booking-1")).toBeInTheDocument()
    expect(sent[1]).toMatchObject({ checkOut: "2026-08-13", guests: [MEMBER, VISITOR] })
    expect(earlierNotice()).not.toBeInTheDocument()
  })

  it("goes when the member presses again", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    answers.push(refused("Not this weekend."), refused("Nor this one."))
    await release()
    await press("Continue")
    await press(CONFIRM)
    await waitFor(() => expect(errorBox()).toHaveTextContent("Nor this one."))
    expect(earlierNotice()).not.toBeInTheDocument()
  })

  it("is left in the ordinary error box while the booking is still on the page", async () => {
    await reachReview()
    answers.push(refused("Not this weekend."))
    await press(CONFIRM)
    await waitFor(() => expect(errorBox()).toHaveTextContent("Not this weekend."))
    expect(earlierNotice()).not.toBeInTheDocument()
  })
})

describe("a full lodge (ALP-1163)", () => {
  it("never offers to waitlist a party it was not told about", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    answers.push(full)
    await release()

    expect(earlierNotice()).toHaveTextContent(`${EARLIER}, and its buttons act on what it shows now. About that booking: The lodge is full.`)
    expect(button("Join Waitlist")).not.toBeInTheDocument()
    await press("Continue")
    await screen.findByText("Total")
    expect(button("Join Waitlist")).not.toBeInTheDocument()

    // Changing back to the very party that was refused does not bring it back either.
    await press("Back")
    await press("One guest")
    expect(button("Join Waitlist")).not.toBeInTheDocument()
    await press("Continue")
    expect((await screen.findByText("Total")).parentElement).toHaveTextContent("$200.00")
    expect(button("Join Waitlist")).not.toBeInTheDocument()
    expect(sent).toHaveLength(1)
  })

  it("is not offered on the changed booking's review when the answer lands there", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    await press("Continue")
    await screen.findByText("Total")
    answers.push(full)
    await release()
    expect(earlierNotice()).toHaveTextContent("The lodge is full.")
    expect(button("Join Waitlist")).not.toBeInTheDocument()
  })

  it("takes the offer away once the member goes back or changes the party", async () => {
    await reachReview()
    answers.push(full)
    await press(CONFIRM)
    await screen.findByRole("button", { name: "Join Waitlist" })

    await press("Back")
    expect(button("Join Waitlist")).not.toBeInTheDocument()
    await press("Two guests")
    expect(button("Join Waitlist")).not.toBeInTheDocument()
    await press("Continue")
    expect((await screen.findByText("Total")).parentElement).toHaveTextContent("$400.00")
    expect(button("Join Waitlist")).not.toBeInTheDocument()
  })

  it("waitlists the party it was refused for, and holds the other buttons meanwhile", async () => {
    await reachReview()
    answers.push(full)
    await press(CONFIRM)
    await screen.findByRole("button", { name: "Join Waitlist" })
    const release = holdNext("/api/bookings")
    await press("Join Waitlist")
    expect(button(CONFIRM)).toBeDisabled()
    expect(button(DRAFT)).toBeDisabled()
    answers.push(saved("WAITLISTED"))
    await release()
    expect(sent.map(({ waitlist, guests }) => [waitlist, guests.length])).toEqual([[undefined, 1], [true, 1]])
    expect(push).toHaveBeenCalledWith("/bookings/booking-1")
    expect(toastInfo).not.toHaveBeenCalled()
  })

  it("opens a late waitlist place and says which party it is for", async () => {
    await reachReview()
    answers.push(full)
    await press(CONFIRM)
    await screen.findByRole("button", { name: "Join Waitlist" })
    const release = holdNext("/api/bookings")
    await press("Join Waitlist")
    await press("Back")
    await press("Two guests")
    answers.push(saved("WAITLISTED"))
    await release()
    expect(sent[1].guests).toHaveLength(1)
    expect(push).toHaveBeenCalledWith("/bookings/booking-1")
    expect(toastInfo).toHaveBeenCalledWith(
      `This is the booking you asked for when you pressed Join Waitlist for ${EARLIER}. ${NOT_PART_OF_IT}`,
      { duration: Infinity, closeButton: true },
    )
  })

  it("cannot be joined from the card while a draft is being saved", async () => {
    await reachReview()
    answers.push(full)
    await press(CONFIRM)
    await screen.findByRole("button", { name: "Join Waitlist" })
    const release = holdNext("/api/bookings")
    await press(DRAFT)
    expect(button("Join Waitlist")).toBeDisabled()
    answers.push(refused("Not this weekend."))
    await release()
    expect(button("Join Waitlist")).toBeEnabled()
    expect(sent).toHaveLength(2)
  })

  it("tells a late waitlist refusal about the party it was pressed for", async () => {
    await reachReview()
    answers.push(full)
    await press(CONFIRM)
    await screen.findByRole("button", { name: "Join Waitlist" })
    const release = holdNext("/api/bookings")
    await press("Join Waitlist")
    await press("Back")
    await press("Two guests")
    answers.push(refused("The waitlist is closed."))
    await release()
    expect(earlierNotice()).toHaveTextContent(
      `since you tried to join the waitlist for ${EARLIER}, and its buttons act on what it shows now. About that booking: The waitlist is closed.`,
    )
    expectChangedPartyOnGuests()
  })
})

describe("a booking that WAS made after the page changed (ALP-1163)", () => {
  const MADE = `This is the booking you confirmed for ${EARLIER}. ${NOT_PART_OF_IT}`

  it("opens at the payment step and says which booking it is", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    answers.push(saved("PAYMENT_PENDING"))
    await release()
    expect(screen.getByText("Pay 20000 for booking-1")).toBeInTheDocument()
    expect(earlierNotice()).toHaveTextContent(MADE)
    expect(errorBox()).toBeEmptyDOMElement()
  })

  it("takes the place of the changed booking's own review, at the price it was confirmed for", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    await press("Continue")
    expect((await screen.findByText("Total")).parentElement).toHaveTextContent("$400.00")
    answers.push(saved("PAYMENT_PENDING"))
    await release()
    expect(screen.getByText("Pay 20000 for booking-1")).toBeInTheDocument()
    expect(screen.queryByText("Total")).not.toBeInTheDocument()
    expect(earlierNotice()).toHaveTextContent(MADE)
  })

  it.each([
    ["a price", "/api/bookings/quote"],
    ["a check of new dates", "/api/availability/check"],
  ])("is not taken off the page by %s still running for the changed booking", async (_name, address) => {
    const release = await pressThenAddGuest(CONFIRM)
    const releaseChange = holdNext(address)
    if (address.includes("quote")) await press("Continue")
    else {
      await press("Back")
      await press("Three nights")
    }
    await waitFor(() => expect(holding).toHaveLength(0))
    answers.push(saved("PAYMENT_PENDING"))
    await release()
    await releaseChange()
    expect(screen.getByText("Pay 20000 for booking-1")).toBeInTheDocument()
    expect(errorBox()).toBeEmptyDOMElement()
  })

  it("drops the changed booking's own refusal, which is about nothing on the page now", async () => {
    const release = await pressThenAddGuest(CONFIRM)
    quoteAnswers.push(refused("Robin cannot be priced."))
    await press("Continue")
    await waitFor(() => expect(errorBox()).toHaveTextContent("Robin cannot be priced."))
    answers.push(saved("PAYMENT_PENDING"))
    await release()
    expect(errorBox()).toBeEmptyDOMElement()
  })

  it.each([
    [CONFIRM, "PENDING", "/bookings/booking-1#payment", "the booking you confirmed"],
    [DRAFT, "DRAFT", "/bookings/booking-1", "the draft you saved"],
  ])("opens on its own page and says which it is: %s", async (name, status, address, made) => {
    const release = await pressThenAddGuest(name)
    answers.push(saved(status))
    await release()
    expect(push).toHaveBeenCalledWith(address)
    // It outlives the page it was said on, so it waits to be closed.
    expect(toastInfo).toHaveBeenCalledWith(
      `This is ${made} for ${EARLIER}. ${NOT_PART_OF_IT}`,
      { duration: Infinity, closeButton: true },
    )
  })

  it("says nothing extra when the page has not changed", async () => {
    await reachReview()
    answers.push(saved("PAYMENT_PENDING"))
    await press(CONFIRM)
    expect(await screen.findByText("Pay 20000 for booking-1")).toBeInTheDocument()
    expect(earlierNotice()).not.toBeInTheDocument()
    expect(toastInfo).not.toHaveBeenCalled()
  })
})

describe("while the earlier press is unanswered (ALP-1163)", () => {
  const waitingFor = (it: string) =>
    `Still waiting for an answer about the earlier ${it} for Alex Member. You cannot book, join the waitlist or save this one until it arrives. If none comes within a few minutes, open My Bookings in this tab to see whether it was made. If it was not, open Book a Stay again from there`
  const COMES_BACK = " and your changed booking comes back."
  const NOT_KEPT = ". What you changed here is not kept, so you will have to enter it again."

  it.each([
    [CONFIRM, "booking"],
    [DRAFT, "draft"],
  ])("says why the changed booking's buttons do nothing yet, and stops once it is answered: %s", async (name, it) => {
    const release = await pressThenAddGuest(name)
    await press("Continue")
    await screen.findByText("Total")
    // Under their own names: neither is making the booking on the page.
    expect(button(CONFIRM)).toBeDisabled()
    expect(button(DRAFT)).toBeDisabled()
    expect(button("Back")).toBeEnabled()
    expect(screen.getByText(waitingFor(it) + COMES_BACK)).toBeInTheDocument()

    answers.push(refused("Not this weekend."))
    await release()
    expect(screen.queryByText(/Still waiting for an answer/)).not.toBeInTheDocument()
    expect(button(CONFIRM)).toBeEnabled()
    expect(button(DRAFT)).toBeEnabled()
  })

  /** The page has gone, as it does when the member opens My Bookings, and they open Book a Stay from there. */
  function openAgainFromMyBookings() {
    cleanup()
    address.query = ""
    render(<BookPage />)
  }

  it.each([
    ["a plain visit", ""],
    ["a Join Work Party visit", "workParty=wp-1"],
  ])("a member whose press is never answered goes on with their change by way of My Bookings: %s", async (_name, query) => {
    address.query = query
    render(<BookPage />)
    if (!query) await press("Two nights")
    await press("One guest")
    await press("Continue")
    await screen.findByText("Total")
    holdNext("/api/bookings")
    await press(CONFIRM)
    await press("Back")
    await press("Two guests")
    await press("Continue")
    await screen.findByText(waitingFor("booking") + COMES_BACK)

    openAgainFromMyBookings()
    expect((await screen.findByText("Total")).parentElement).toHaveTextContent("$400.00")
    expect(screen.queryByText(/Still waiting for an answer/)).not.toBeInTheDocument()
    answers.push(refused("Not this weekend."))
    await press(CONFIRM)
    await waitFor(() => expect(errorBox()).toHaveTextContent("Not this weekend."))
    expect(sent[1].guests).toHaveLength(2)
    // The same key, so the server can find the first booking if it was made after all.
    expect(sent[1].attempt.key).toBe(sent[0].attempt.key)
  })

  it("says so where the change cannot come back: a visit that replaces a request", async () => {
    address.query = "replaceRequest=req-1"
    await pressThenAddGuest(CONFIRM)
    await press("Continue")
    await screen.findByText(waitingFor("booking") + NOT_KEPT)

    openAgainFromMyBookings()
    await screen.findByRole("button", { name: "Two nights" })
    expect(screen.queryByText("Total")).not.toBeInTheDocument()
    expect(window.sessionStorage.getItem("booking-wizard-work") ?? "").not.toContain("Robin")
  })

  it.each([
    [CONFIRM, "PENDING", "booking"],
    [DRAFT, "DRAFT", "draft"],
  ])("says the earlier one is opening, not that this one is being made: %s", async (name, status, it) => {
    const release = await pressThenAddGuest(name)
    await press("Continue")
    await screen.findByText("Total")
    answers.push(saved(status))
    await release()
    expect(push).toHaveBeenCalledTimes(1)
    expect(screen.getByText(`Opening the earlier ${it} for Alex Member. If it does not open, you will find it under My Bookings.`)).toBeInTheDocument()
    expect(button(CONFIRM)).toBeDisabled()
    expect(button(DRAFT)).toBeDisabled()
  })

  it("says the same of an earlier waitlist press", async () => {
    await reachReview()
    answers.push(full)
    await press(CONFIRM)
    await screen.findByRole("button", { name: "Join Waitlist" })
    const release = holdNext("/api/bookings")
    await press("Join Waitlist")
    await press("Back")
    await press("Continue")
    await screen.findByText(waitingFor("booking") + COMES_BACK)
    answers.push(saved("WAITLISTED"))
    await release()
    expect(screen.getByText("Opening the earlier booking for Alex Member. If it does not open, you will find it under My Bookings.")).toBeInTheDocument()
  })

  it("does not say nothing was saved when a retry is unanswered on the new page", async () => {
    await reachReview()
    const release = holdNext("/api/bookings")
    await press(CONFIRM)
    cleanup()
    render(<BookPage />)
    await screen.findByText("Total")
    const retry = holdNext("/api/bookings")
    await press(CONFIRM)
    expect(sent[1].attempt.key).toBe(sent[0].attempt.key)
    answers.push(refused("Nothing was saved.", { code: BOOKING_CREATE_CONTENDED_CODE }, 503))
    await release()
    expect(toastInfo.mock.calls[0][0]).toContain("Open My Bookings to check before trying again.")
    expect(toastInfo.mock.calls[0][0]).not.toContain("Nothing was saved")
    expect(button("Creating booking...")).toBeDisabled()
    answers.push(saved("PAYMENT_PENDING"))
    await retry()
    expect(screen.getByText("Pay 20000 for booking-1")).toBeInTheDocument()
  })

  it("lets the member open the earlier booking from a refusal after leaving", async () => {
    await reachReview()
    const release = holdNext("/api/bookings")
    await press(CONFIRM)
    cleanup()
    answers.push(refused("Open that booking", { code: BOOKING_ATTEMPT_DIFFERENT_CODE, bookingId: "booking-9" }, 409))
    await release()
    expect(push).not.toHaveBeenCalled()
    const { action } = toastInfo.mock.calls[0][1]
    expect(action?.label).toBe("Open that booking")
    action.onClick()
    expect(push).toHaveBeenCalledWith("/bookings/booking-9")
  })

  it.each([
    ["a full lodge changes nothing on it", full, null, "The lodge is full."],
    ["a booking that was made still opens", saved("PENDING"), "/bookings/booking-1#payment", "booking you confirmed"],
    ["a card booking is announced without moving them", saved("PAYMENT_PENDING"), null, "My Bookings"],
  ])("once the member has left and their work is back on the page, %s", async (_name, answer, opened, message) => {
    await reachReview()
    const release = holdNext("/api/bookings")
    await press(CONFIRM)
    await waitFor(() => expect(sent).toHaveLength(1))
    cleanup()
    render(<BookPage />)
    await screen.findByText("Total")
    vi.mocked(window.scrollTo).mockClear()
    answers.push(answer)
    await release()
    expect(screen.getByText("Total")).toBeInTheDocument()
    expect(errorBox()).toBeEmptyDOMElement()
    expect(button("Join Waitlist")).not.toBeInTheDocument()
    expect(button(CONFIRM)).toBeEnabled()
    expect(push.mock.calls).toEqual(opened ? [[opened]] : [])
    expect(window.scrollTo).not.toHaveBeenCalled()
    expect(toastInfo).toHaveBeenCalledTimes(1)
    expect(toastInfo).toHaveBeenCalledWith(expect.stringContaining(message), { duration: Infinity, closeButton: true })
    expect(toastInfo.mock.calls[0][0]).toContain(EARLIER)
  })

  it("drops a refusal of the old party when the member edits it", async () => {
    await reachReview()
    answers.push(refused("Alex cannot book this stay."))
    await press(CONFIRM)
    await waitFor(() => expect(errorBox()).toHaveTextContent("Alex cannot book this stay."))
    await press("Back")
    await press("Two guests")
    expectChangedPartyOnGuests()
  })

  it.each([
    ["a plain visit", "", " and your booking comes back."],
    ["a visit that replaces a request", "replaceRequest=req-1", ". What you entered here is not kept, so you will have to enter it again."],
  ])("gives a way on without calling the unchanged booking an earlier one: %s", async (_name, query, way) => {
    address.query = query
    await reachReview()
    const release = holdNext("/api/bookings")
    await press(CONFIRM)
    expect(button("Creating booking...")).toBeDisabled()
    expect(
      screen.getByText(`Waiting for an answer. If none comes within a few minutes, open My Bookings in this tab to see whether it was made. If it was not, open Book a Stay again from there${way}`),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Still waiting for an answer/)).not.toBeInTheDocument()
    answers.push(saved("PENDING"))
    await release()
    expect(screen.getByText(/Opening your booking/)).toBeInTheDocument()
    expect(screen.queryByText(/within a few minutes/)).not.toBeInTheDocument()
  })
})
