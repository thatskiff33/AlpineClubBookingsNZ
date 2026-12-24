// @vitest-environment jsdom

/*
  #5347 step 12c: the booking desk's create page reads a refused quote, create
  or draft the one shared way. A worded 403 keeps its sentence; a bare 403 shows
  the shared save reason (the quote, which writes nothing, names the permission
  instead); a 4xx shows the route's sentence; the route's worded busy 503 and Xero
  lock-date 503 are kept. A create or a draft can hold beds, take payment and
  send email, so a server fault, a dropped connection or a success that cannot be
  read says the outcome could not be confirmed, never that it failed. The
  warn-and-confirm questions still open on their codes, but a 403 is never one.

  MUTATION PROOF. Put `data.error || "Failed to create booking"` back in the
  page, or take `contended: true` out of `createRefusal`, and the cases below fail.
*/

import "@testing-library/jest-dom/vitest"
import { readFileSync } from "node:fs"
import { useEffect } from "react"
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@/lib/__tests__/support/club-time-render"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const MEMBER = {
  id: "member-1",
  firstName: "Alex",
  lastName: "Member",
  email: "alex@example.test",
  ageTier: "ADULT",
}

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
  MemberPicker: ({ onSelect }: { onSelect: (member: typeof MEMBER) => void }) => (
    <button onClick={() => onSelect(MEMBER)}>Pick member</button>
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
  CREATE_FAILED,
  CREATE_SERVER_UNCONFIRMED,
  CREATE_UNCONFIRMED,
  DRAFT_FAILED,
  DRAFT_SERVER_UNCONFIRMED,
  DRAFT_UNCONFIRMED,
  QUOTE_FAILED,
  QUOTE_FORBIDDEN,
} from "@/app/(admin)/admin/booking-desk/book/_lib/booking-create-refusals"
import {
  contendedRefusalCases,
  loadRefusalCases,
} from "@/lib/__tests__/support/refund-refusal-cases"
import { TRANSACTION_CONTENDED_CODE, TRANSACTION_CONTENDED_MESSAGE } from "@/lib/transaction-contended-response"

function response(body: unknown, init?: { status?: number }) {
  return Response.json(body, { status: init?.status ?? 200 })
}


const QUOTE = {
  guests: [{ ageTier: "ADULT", isMember: false, nights: 2, priceCents: 0 }],
  totalPriceCents: 0,
  availableCreditCents: 0,
}

// Each answer is a factory: a Response body can be read once.
let quoteAnswer: () => Response | Promise<Response>
let createAnswer: () => Response | Promise<Response>

beforeEach(() => {
  quoteAnswer = () => response(QUOTE)
  createAnswer = () => response({ id: "booking-new" })
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url.includes("/api/admin/bookings/eligible-family")) {
        return response({ familyMembers: [], ownDependants: [] })
      }
      if (url.includes("/api/availability/check")) {
        return response({
          minAvailable: 20,
          lodgeCapacity: 30,
          nightDetails: [{ occupiedBeds: 10, availableBeds: 20 }],
        })
      }
      if (url.includes("/api/payments/options")) {
        return response({ methods: { internetBanking: { enabled: false } } })
      }
      if (url.includes("/api/bookings/quote")) return quoteAnswer()
      if (url.includes("/api/bookings")) return createAnswer()
      return response({})
    }),
  )
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

async function reachGuestStep() {
  render(<AdminBookPage />)
  fireEvent.click(screen.getByRole("button", { name: "Pick member" }))
  fireEvent.click(await screen.findByRole("button", { name: "Choose dates" }))
  fireEvent.click(await screen.findByRole("button", { name: "Add a visitor" }))
}

async function reachReviewStep() {
  await reachGuestStep()
  fireEvent.click(screen.getByRole("button", { name: "Continue" }))
  await screen.findByRole("button", { name: "Confirm Booking" })
}

async function create() {
  fireEvent.click(screen.getByRole("button", { name: "Confirm Booking" }))
  fireEvent.click(await screen.findByRole("button", { name: "Create without emailing" }))
}

const alertElement = () => document.getElementById("admin-book-action-error")
const alertSays = (text: string | RegExp) => waitFor(() => expect(alertElement()).toHaveTextContent(text))

const dropped = () => {
  throw new TypeError("Failed to fetch")
}
const unreadable = () => new Response("<html>Gateway</html>", { status: 200, headers: { "Content-Type": "text/html" } })

describe("the price quote", () => {
  it.each(loadRefusalCases(QUOTE_FAILED, QUOTE_FORBIDDEN))("%s", async (_name, answer, expected) => {
    quoteAnswer = answer
    await reachGuestStep()
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    await alertSays(expected)
  })
})

describe("creating a booking", () => {
  // A 403 is a refusal, never a question: its code does not open the confirm step.
  it.each(contendedRefusalCases(CREATE_SERVER_UNCONFIRMED))("%s", async (_name, answer, expected) => {
    createAnswer = answer
    await reachReviewStep()
    await create()
    // A 4xx keeps the route's sentence; a bare 403 gets the shared reason; a 5xx cannot say it failed.
    await alertSays(expected)
    expect(alertElement()).not.toHaveTextContent(/Failed to create booking|PrismaClient/)
  })

  it("keeps the route's busy 503, nothing was saved", async () => {
    createAnswer = () => response({ error: TRANSACTION_CONTENDED_MESSAGE, code: TRANSACTION_CONTENDED_CODE }, { status: 503 })
    await reachReviewStep()
    await create()
    await alertSays(TRANSACTION_CONTENDED_MESSAGE)
  })

  it("keeps the Xero lock-date 503 sentence and its reconnect link", async () => {
    createAnswer = () =>
      response({ error: "Xero needs to be reconnected.", code: "XERO_LOCK_DATE_CHECK_FAILED", reason: "reconnect_required" }, { status: 503 })
    await reachReviewStep()
    await create()
    await alertSays("Xero needs to be reconnected.")
    expect(screen.getByRole("link", { name: "Go to Xero setup" })).toBeInTheDocument()
  })

  it("says a dropped connection could not be confirmed, never failed or 'Failed to fetch'", async () => {
    await reachReviewStep()
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (String(input).endsWith("/api/bookings") ? dropped() : response({}))))
    await create()
    await alertSays(CREATE_UNCONFIRMED)
    expect(alertElement()).not.toHaveTextContent(/Failed to fetch|Failed to create/)
    expect(screen.getByRole("button", { name: "Confirm Booking" })).toBeEnabled()
  })

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    createAnswer = unreadable
    await reachReviewStep()
    await create()
    await alertSays(CREATE_UNCONFIRMED)
  })

  it("says a success with no booking id could not be confirmed", async () => {
    createAnswer = () => response({ ok: true })
    await reachReviewStep()
    await create()
    await alertSays(CREATE_UNCONFIRMED)
  })

  it("says the route's own unexpected-fault reply could not be confirmed, never failed", async () => {
    // The route's last catch: a fault that can follow the commit or a lost connection at commit.
    createAnswer = () => response({ error: "Failed to create booking" }, { status: 500 })
    await reachReviewStep()
    await create()
    await alertSays(CREATE_SERVER_UNCONFIRMED)
    expect(alertElement()).not.toHaveTextContent(CREATE_FAILED)
  })

  it("gives a 4xx with no sentence the screen's own message", async () => {
    createAnswer = () => response({}, { status: 400 })
    await reachReviewStep()
    await create()
    await alertSays(CREATE_FAILED)
  })

  it("still opens the over-capacity question on a 409 that carries its code", async () => {
    createAnswer = () =>
      response({ code: "OVER_CAPACITY_CONFIRM_REQUIRED", error: "Over capacity", nightDetails: [{ date: "2026-08-10", availableBeds: -2 }] }, { status: 409 })
    await reachReviewStep()
    await create()
    expect(await screen.findByText("Some nights are over lodge capacity")).toBeInTheDocument()
    expect(alertElement()).toBeEmptyDOMElement()
  })

  it("shows a 403 that carries that code as a refusal, never as a question", async () => {
    createAnswer = () =>
      response({ code: "OVER_CAPACITY_CONFIRM_REQUIRED", error: "Bookings edit access is needed." }, { status: 403 })
    await reachReviewStep()
    await create()
    await alertSays("Bookings edit access is needed.")
    expect(screen.queryByText("Some nights are over lodge capacity")).not.toBeInTheDocument()
  })
})

describe("saving a draft", () => {
  const draft = async () => fireEvent.click(screen.getByRole("button", { name: "Save as Draft" }))

  it.each(contendedRefusalCases(DRAFT_SERVER_UNCONFIRMED))("%s", async (_name, answer, expected) => {
    createAnswer = answer
    await reachReviewStep()
    await draft()
    await alertSays(expected)
    expect(alertElement()).not.toHaveTextContent(/Failed to save draft|PrismaClient/)
  })

  it("says a dropped connection could not be confirmed, never failed or 'Failed to fetch'", async () => {
    await reachReviewStep()
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => (String(input).endsWith("/api/bookings") ? dropped() : response({}))))
    await draft()
    await alertSays(DRAFT_UNCONFIRMED)
    expect(alertElement()).not.toHaveTextContent(/Failed to fetch|Failed to save/)
  })

  it("says a success whose reply cannot be read could not be confirmed", async () => {
    createAnswer = unreadable
    await reachReviewStep()
    await draft()
    await alertSays(DRAFT_UNCONFIRMED)
  })

  it("says the route's own unexpected-fault reply could not be confirmed, never failed", async () => {
    createAnswer = () => response({ error: "Failed to create draft booking" }, { status: 500 })
    await reachReviewStep()
    await draft()
    await alertSays(DRAFT_SERVER_UNCONFIRMED)
    expect(alertElement()).not.toHaveTextContent(DRAFT_FAILED)
  })

  it("gives a 4xx with no sentence the screen's own message", async () => {
    createAnswer = () => response({}, { status: 400 })
    await reachReviewStep()
    await draft()
    await alertSays(DRAFT_FAILED)
  })
})

// The screens read these two replies as "outcome unknown" only because the route
// answers 500, not 400, for an unexpected fault; pinned against its source.
describe("the route's unexpected-fault replies", () => {
  it("are 500, because they can follow the commit", () => {
    const route = readFileSync("src/app/api/bookings/route.ts", "utf8")
    expect(route).toMatch(/\{ error: "Failed to create booking" \},\s*\{ status: 500 \}/)
    expect(route).toMatch(/\{ error: "Failed to create draft booking" \},\s*\{ status: 500 \}/)
  })
})
