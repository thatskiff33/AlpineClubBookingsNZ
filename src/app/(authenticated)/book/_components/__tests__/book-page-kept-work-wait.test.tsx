// @vitest-environment jsdom

/*
  ALP-1247: a member comes back to /book with work kept in the tab, and the lodge
  list lands before the sign-in check. No lodge or dates are offered until the
  kept work is back or has been given up on, so none can be chosen and replaced.
*/

import "@testing-library/jest-dom/vitest"
import { act, cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const signIn = vi.hoisted(() => ({ current: {} as { data: unknown; status: string } }))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock("next-auth/react", () => ({ useSession: () => signIn.current }))
vi.mock("@/lib/access-roles", () => ({ hasAdminAccess: () => false }))
vi.mock("@/components/club-identity-provider", () => ({
  useClubIdentity: () => ({ lodgeCapacity: 20 }),
}))
vi.mock("@/components/booking-calendar", () => ({
  BookingCalendar: ({ selectedCheckIn }: { selectedCheckIn: string | null }) => (
    <div data-testid="calendar">{selectedCheckIn}</div>
  ),
}))

import BookPage from "@/app/(authenticated)/book/page"
import { saveWizardWork } from "@/lib/booking-wizard-work"

const WAITING = "Checking for a booking kept in this tab..."
const UNANSWERED = { data: undefined, status: "loading" }
const FAILED = { data: null, status: "unauthenticated" }
const ANSWERED = {
  data: { user: { id: "member-1", role: "MEMBER", accessRoles: [] } },
  status: "authenticated",
}

function keepWork() {
  saveWizardWork({
    memberId: "member-1",
    lodgeId: "lodge-2",
    checkIn: "2026-08-10",
    checkOut: "2026-08-12",
    step: "dates",
    guests: [],
    notes: "",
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
  })
}

/** The page once the lodge list has landed, and a way to change what the sign-in check says. */
async function openPage() {
  const view = render(<BookPage />)
  await act(async () => {})
  await act(async () => {})
  return async (answer: typeof signIn.current) => {
    signIn.current = answer
    await act(async () => view.rerender(<BookPage />))
  }
}

beforeEach(() => {
  signIn.current = UNANSWERED
  window.sessionStorage.clear()
  vi.stubGlobal("scrollTo", vi.fn())
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes("/api/lodges")) {
        const lodges = ["1", "2"].map((n) => ({ id: `lodge-${n}`, name: `Lodge ${n}`, active: true }))
        return Response.json({ lodges })
      }
      if (url.includes("/api/member/subscription-status")) return Response.json({ status: "PAID" })
      return Response.json({}, { status: 404 })
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

describe("the dates step while kept work is being brought back (ALP-1247)", () => {
  it("offers no lodge or dates until the sign-in check answers, then shows the kept ones", async () => {
    keepWork()
    const signInAnswers = await openPage()
    expect(screen.getByText(WAITING)).toBeInTheDocument()
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument()
    expect(screen.queryByTestId("calendar")).not.toBeInTheDocument()

    await signInAnswers(ANSWERED)
    expect(await screen.findByTestId("calendar")).toHaveTextContent("2026-08-10")
    expect(screen.getByRole("combobox")).toHaveTextContent("Lodge 2")
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument()
    expect(screen.getByTestId("restored-booking-work")).toHaveTextContent("We kept the booking")
  })

  it("opens the dates when the check fails, and offers another try", async () => {
    const reload = vi.fn()
    vi.stubGlobal("location", { ...window.location, reload })
    keepWork()
    const signInAnswers = await openPage()
    await signInAnswers(FAILED)
    expect(await screen.findByTestId("calendar")).toBeEmptyDOMElement()
    expect(screen.getByTestId("restored-booking-work")).toHaveTextContent(
      "We could not bring back the booking kept in this tab. Try again, or choose dates to start a new one in its place.",
    )
    fireEvent.click(screen.getByRole("button", { name: "Try again" }))
    expect(reload).toHaveBeenCalledTimes(1)
  })

  it("offers them straight away with no kept work, before the check answers", async () => {
    await openPage()
    expect(await screen.findByTestId("calendar")).toBeInTheDocument()
    expect(screen.queryByText(WAITING)).not.toBeInTheDocument()
  })
})
