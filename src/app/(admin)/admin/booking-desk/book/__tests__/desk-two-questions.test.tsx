// @vitest-environment jsdom

/*
  ALP-1146: a booking can be over capacity AND leave guests with no adult member.
  The server asks the two questions one at a time and forgets each answer, so the
  page has to carry them. It may only carry an answer to the question the officer
  was shown: the create below refuses exactly as `POST /api/bookings` does, and
  skips a check whose answer it was sent, so an answer sent unasked would never
  be questioned.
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
  MemberPicker: ({ onSelect }: { onSelect: (member: (typeof MEMBERS)[number]) => void }) =>
    MEMBERS.map((member) => (
      <button key={member.id} onClick={() => onSelect(member)}>
        Pick {member.firstName}
      </button>
    )),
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
      <button onClick={() => void onDateSelect("2026-08-17", "2026-08-19")}>Two later nights</button>
    </>
  ),
}))

vi.mock("@/components/guest-form", () => ({
  GuestForm: ({ onGuestsChange }: { onGuestsChange: (guests: unknown[]) => void }) => (
    <>
      <button onClick={() => onGuestsChange([VISITOR])}>One visitor</button>
      <button onClick={() => onGuestsChange([VISITOR, { ...VISITOR, firstName: "Sam" }])}>Two visitors</button>
    </>
  ),
}))

vi.mock("@/components/promo-code-input", () => ({
  PromoCodeInput: () => null,
}))

import AdminBookPage from "@/app/(admin)/admin/booking-desk/book/page"
import { CREATE_UNCONFIRMED } from "@/app/(admin)/admin/booking-desk/book/_lib/booking-create-refusals"

interface Press {
  forMemberId: string
  draft?: boolean
  notifyMember?: boolean
  notes?: string
  confirmOverCapacity?: boolean
  adultMemberHostingReason?: string
  adultSupervisionReason?: string
  attempt: { key: string }
}

/** What the lodge looks like when a press arrives. A test changes it between presses. */
let lodge: {
  /** Nights and how many people over. */
  over: Record<string, number>
  /** Nights a guest has no adult member, or null when the reply cannot be compared. */
  uncovered: string[] | null
  policyVersion: number
  /** Nights a child has no adult (`INV-HOST-054`). */
  childNights: string[]
}
let presses: Press[]
/** Answers handed out before the lodge is looked at: a lost reply, another refusal. */
let first: Array<() => Response>
/** While set, every create waits for it. */
let hold: Promise<void> | null

const lost = (): Response => {
  throw new TypeError("Failed to fetch")
}
const CARD_REFUSED = "The club's card service did not answer. Nothing was saved."
const refusedOtherwise = () => Response.json({ error: CARD_REFUSED }, { status: 422 })

function create(press: Press): Response {
  if (!press.adultSupervisionReason && lodge.childNights.length > 0) {
    return Response.json(
      {
        error: "A child on this booking stays with no adult who has agreed to come.",
        code: "ADULT_SUPERVISION_CONFIRM_REQUIRED",
        adultSupervision: { nights: lodge.childNights, children: [{ name: "Mia Visitor", nights: lodge.childNights }] },
        adultMemberHosting: lodge.uncovered?.length
          ? { details: "No adult member is hosting Robin Visitor.", violations: [] }
          : undefined,
      },
      { status: 409 },
    )
  }
  if (!press.adultMemberHostingReason && lodge.uncovered?.length !== 0) {
    const nights = lodge.uncovered
    return Response.json(
      {
        error: "This booking has non-member guests on nights when no adult member is staying.",
        details: nights ? `No adult member on ${nights.join(", ")}.` : "No adult member is staying.",
        code: "ADULT_MEMBER_HOSTING_CONFIRM_REQUIRED",
        violations: nights
          ? [
              {
                reasonCode: "ADULT_MEMBER_HOSTING_REQUIRED",
                policyId: "policy-1",
                policyVersion: lodge.policyVersion,
                requirements: { uncovered: nights.map((night) => ({ guestRef: "guest:0", guestName: "Robin Visitor", night })) },
              },
            ]
          : undefined,
      },
      { status: 409 },
    )
  }
  if (press.draft) {
    return press.confirmOverCapacity
      ? Response.json({ error: "A draft cannot confirm over capacity." }, { status: 400 })
      : Response.json({ id: "booking-draft" }, { status: 201 })
  }
  const nightDetails = Object.entries(lodge.over).map(([date, over]) => ({ date, availableBeds: -over }))
  if (nightDetails.length > 0 && press.confirmOverCapacity !== true) {
    return Response.json(
      { error: "The target nights are over lodge capacity.", code: "OVER_CAPACITY_CONFIRM_REQUIRED", nightDetails },
      { status: 409 },
    )
  }
  return Response.json({ id: "booking-new" }, { status: 201 })
}

beforeEach(() => {
  lodge = { over: { "2026-08-10": 1 }, uncovered: ["2026-08-10"], policyVersion: 1, childNights: [] }
  presses = []
  first = []
  hold = null
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      if (/\/api\/bookings$/.test(url)) {
        const press = JSON.parse(String(init?.body)) as Press
        presses.push(press)
        await hold
        return first.length > 0 ? first.shift()!() : create(press)
      }
      if (url.includes("/api/admin/bookings/eligible-family")) {
        return Response.json({ familyMembers: [], ownDependants: [] })
      }
      if (url.includes("/api/availability/check")) {
        return Response.json({ minAvailable: 20, lodgeCapacity: 30, nightDetails: [] })
      }
      if (url.includes("/api/payments/options")) {
        return Response.json({ methods: { internetBanking: { enabled: false } } })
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

const CAPACITY = "Some nights are over lodge capacity"
const HOSTING = "No adult member is staying with these guests"
const CHANGED = /This has changed since you answered/
const REASON = "Known to the committee"

const click = async (name: string | RegExp) => fireEvent.click(await screen.findByRole("button", { name }))
const banner = () => document.getElementById("admin-book-action-error")

async function reachReview() {
  await click("Two nights")
  await click("One visitor")
  await click("Continue")
  await screen.findByRole("heading", { name: "Booking Summary" })
}

async function start() {
  render(<AdminBookPage />)
  await click("Pick Alex")
  await reachReview()
}

async function confirm(email = "Create without emailing") {
  await click("Confirm Booking")
  await click(email)
}

/** Waits for one question, and proves the other is not up beside it. */
async function asked(title: string) {
  expect(await screen.findByText(title)).toBeInTheDocument()
  await waitFor(() => expect(screen.getByRole("button", { name: "Confirm Booking" })).toBeEnabled())
  expect(screen.queryByText(title === CAPACITY ? HOSTING : CAPACITY)).not.toBeInTheDocument()
}

async function giveReason(reason = REASON, button = "Record the reason and create") {
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: reason } })
  await click(button)
}

const opened = (id: string) => waitFor(() => expect(push).toHaveBeenCalledExactlyOnceWith(`/bookings/${id}`))

/** Both questions answered, and the create refused for something else. */
async function answerBothThenRefused() {
  await start()
  await confirm()
  await asked(HOSTING)
  await giveReason()
  await asked(CAPACITY)
  first = [refusedOtherwise]
  await click("Confirm over-capacity and create")
  await waitFor(() => expect(banner()).toHaveTextContent(CARD_REFUSED))
}

const sent = (press: Press) => ({
  over: press.confirmOverCapacity,
  reason: press.adultMemberHostingReason,
})

describe("a booking that is over capacity and needs a hosting reason", () => {
  it("is made once the officer has answered each question", async () => {
    await start()
    await confirm()
    await asked(HOSTING)
    await giveReason(`  ${REASON}  `)
    await asked(CAPACITY)
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument()
    await click("Confirm over-capacity and create")
    await opened("booking-new")
    expect(presses.at(-1)).toMatchObject({ confirmOverCapacity: true, adultMemberHostingReason: REASON, notifyMember: false })
    // INV-PAY-182: every request, asked or answered, is a repeat of one press.
    expect(new Set(presses.map((press) => press.attempt.key)).size).toBe(1)
  })

  it("never sends an answer before the server has asked for it", async () => {
    await start()
    await confirm()
    await asked(HOSTING)
    await giveReason()
    await asked(CAPACITY)
    await click("Confirm over-capacity and create")
    await opened("booking-new")
    expect(presses.map(sent)).toEqual([
      { over: undefined, reason: undefined },
      { over: undefined, reason: REASON },
      { over: true, reason: undefined },
      { over: true, reason: REASON },
    ])
  })

  it("keeps both answers for a later Confirm, and takes that Confirm's own email choice", async () => {
    await answerBothThenRefused()
    fireEvent.change(screen.getByLabelText("Notes (optional)"), { target: { value: "Late arrival" } })
    presses = []
    await confirm("Create and email member")
    await opened("booking-new")
    expect(sent(presses[0])).toEqual({ over: undefined, reason: undefined })
    expect(presses.at(-1)).toMatchObject({
      confirmOverCapacity: true,
      adultMemberHostingReason: REASON,
      notifyMember: true,
      notes: "Late arrival",
    })
    expect(presses).toHaveLength(3)
  })

  it("finds the booking an answered press made before its reply was lost", async () => {
    await start()
    await confirm()
    await asked(HOSTING)
    first = [lost]
    await giveReason()
    await waitFor(() => expect(banner()).toHaveTextContent(CREATE_UNCONFIRMED))
    first = [() => Response.json({ id: "booking-first" })]
    await confirm()
    await opened("booking-first")
    expect(presses.at(-1)?.attempt.key).toBe(presses[0].attempt.key)
  })
})

describe("a question whose facts have changed since it was answered", () => {
  it.each<[string, () => void, string, RegExp]>([
    ["a larger overrun", () => (lodge.over = { "2026-08-10": 4 }), CAPACITY, /2026-08-10: 4 over capacity/],
    ["another night over", () => (lodge.over = { "2026-08-11": 1 }), CAPACITY, /2026-08-11: 1 over capacity/],
    ["another night uncovered", () => (lodge.uncovered = ["2026-08-11"]), HOSTING, /No adult member on 2026-08-11/],
    ["a changed hosting rule", () => (lodge.policyVersion = 2), HOSTING, /No adult member on 2026-08-10/],
  ])("%s is shown again and not answered from memory", async (_name, change, title, facts) => {
    await answerBothThenRefused()
    change()
    presses = []
    await confirm()
    await asked(title)
    expect(screen.getByText(CHANGED)).toBeInTheDocument()
    expect(screen.getByText(facts)).toBeInTheDocument()
    expect(presses.some((press) => (title === CAPACITY ? press.confirmOverCapacity : press.adultMemberHostingReason))).toBe(false)
    expect(push).not.toHaveBeenCalled()

    if (title === CAPACITY) await click("Confirm over-capacity and create")
    else {
      // The old reason was about other nights.
      expect(screen.getByLabelText("Reason")).toHaveValue("")
      await giveReason("The aunt arrives a day later")
    }
    await opened("booking-new")
    expect(presses.at(-1)).toMatchObject({
      confirmOverCapacity: true,
      adultMemberHostingReason: title === CAPACITY ? REASON : "The aunt arrives a day later",
    })
  })

  it("is shown again when the overrun grows while the reason is being given", async () => {
    await answerBothThenRefused()
    lodge = { over: { "2026-08-10": 3 }, uncovered: ["2026-08-11"], policyVersion: 1, childNights: [] }
    await confirm()
    await asked(HOSTING)
    await giveReason("Second reason")
    await asked(CAPACITY)
    expect(screen.getByText(CHANGED)).toBeInTheDocument()
    expect(screen.getByText(/3 over capacity/)).toBeInTheDocument()
  })

  it("is shown again when the reply does not say what it is about", async () => {
    lodge.uncovered = null
    await start()
    await confirm()
    await asked(HOSTING)
    first = [refusedOtherwise]
    await giveReason()
    await waitFor(() => expect(banner()).toHaveTextContent(CARD_REFUSED))
    presses = []
    await confirm()
    await asked(HOSTING)
    expect(presses).toHaveLength(1)
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument()
  })
})

describe("a reason typed again after it was given", () => {
  it("is not replaced by the one given before", async () => {
    await start()
    await confirm()
    await asked(HOSTING)
    first = [refusedOtherwise]
    await giveReason()
    await waitFor(() => expect(banner()).toHaveTextContent(CARD_REFUSED))
    fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "A better reason" } })
    presses = []
    await confirm()
    await asked(HOSTING)
    expect(presses.map(sent)).toEqual([{ over: undefined, reason: undefined }])
    expect(screen.getByLabelText("Reason")).toHaveValue("A better reason")
  })
})

describe("answers belong to one booking", () => {
  it.each<[string, () => Promise<void>]>([
    ["another member", async () => {
      await click("Pick Bo")
      await reachReview()
    }],
    ["another party", async () => {
      await click("Back")
      await click("Two visitors")
      await click("Continue")
    }],
    ["other dates", async () => {
      await click("Back")
      await click("Back")
      await click("Two later nights")
      await click("One visitor")
      await click("Continue")
    }],
    ["another lodge", async () => {
      await click("Back")
      await click("Back")
      await click("Move to Lodge B")
      await reachReview()
    }],
    ["going back a step, with nothing changed", async () => {
      await click("Back")
      await click("Continue")
    }],
  ])("%s means each question is asked afresh", async (_name, change) => {
    await answerBothThenRefused()
    await change()
    await screen.findByRole("heading", { name: "Booking Summary" })
    expect(screen.queryByText(CAPACITY)).not.toBeInTheDocument()
    presses = []
    await confirm()
    await asked(HOSTING)
    expect(screen.queryByText(CHANGED)).not.toBeInTheDocument()
    expect(screen.getByLabelText("Reason")).toHaveValue("")
    await giveReason("For this booking")
    await asked(CAPACITY)
    expect(presses.map(sent)).toEqual([
      { over: undefined, reason: undefined },
      { over: undefined, reason: "For this booking" },
    ])
  })

  it("sends nothing more once the officer has left the booking a question was about", async () => {
    await answerBothThenRefused()
    let release = () => {}
    hold = new Promise<void>((resolve) => (release = resolve))
    presses = []
    await confirm()
    await waitFor(() => expect(presses).toHaveLength(1))
    await click("Pick Bo")
    await act(async () => release())
    await waitFor(() => expect(banner()).toHaveTextContent("The page has changed since you tried to make a booking for Alex Member"))
    expect(presses).toHaveLength(1)
  })
})

describe("a child with no adult staying (ALP-1353)", () => {
  const CHILD = "A child is staying with no adult"

  it("lists the nights and answers both rules with one reason", async () => {
    lodge = { ...lodge, over: {}, childNights: ["2026-08-10", "2026-08-11"] }
    await start()
    await confirm()
    await asked(CHILD)
    expect(screen.getByText(/Mia Visitor: .*10 Aug 2026.* and .*11 Aug 2026/)).toBeInTheDocument()
    expect(screen.getByLabelText("Reason")).toHaveAccessibleDescription(/Mia Visitor: .*10 Aug 2026/)
    expect(screen.getByText("No adult member is hosting Robin Visitor.")).toBeInTheDocument()
    expect(screen.getByText(/The member can read this reason/)).toBeInTheDocument()
    await giveReason()
    await opened("booking-new")
    expect(presses).toHaveLength(2)
    expect(presses[0]).not.toHaveProperty("adultSupervisionReason")
    expect(presses[1]).toMatchObject({ adultSupervisionReason: REASON, adultMemberHostingReason: REASON })
  })

  it("asks again, with the reason cleared, when the nights have changed", async () => {
    lodge = { ...lodge, over: { "2026-08-10": 1 }, uncovered: [], childNights: ["2026-08-10"] }
    await start()
    await confirm()
    await asked(CHILD)
    await giveReason()
    await asked(CAPACITY)
    first = [refusedOtherwise]
    await click("Confirm over-capacity and create")
    await waitFor(() => expect(banner()).toHaveTextContent(CARD_REFUSED))
    lodge.childNights = ["2026-08-10", "2026-08-11"]
    await confirm()
    await asked(CHILD)
    expect(screen.getByText(CHANGED)).toBeInTheDocument()
    expect(screen.getByLabelText("Reason")).toHaveValue("")
  })
})

describe("Save as Draft", () => {
  it("answers the hosting question with the reason already given, and never confirms over capacity", async () => {
    await answerBothThenRefused()
    presses = []
    await click("Save as Draft")
    await opened("booking-draft")
    expect(presses.map(sent)).toEqual([
      { over: undefined, reason: undefined },
      { over: undefined, reason: REASON },
    ])
    expect(presses.every((press) => press.draft)).toBe(true)
  })

  it("is told of an over-capacity refusal, never offered a confirmation a draft cannot carry", async () => {
    await start()
    first = [
      () =>
        Response.json(
          { error: "The target nights are over lodge capacity.", code: "OVER_CAPACITY_CONFIRM_REQUIRED", nightDetails: [] },
          { status: 409 },
        ),
    ]
    await click("Save as Draft")
    await waitFor(() => expect(banner()).toHaveTextContent("The target nights are over lodge capacity."))
    expect(screen.queryByText(CAPACITY)).not.toBeInTheDocument()
  })

  it("carries a draft's reason on to a Confirm", async () => {
    await start()
    await click("Save as Draft")
    await asked(HOSTING)
    expect(screen.getByText(/^You can still save this draft\. Say why/)).toBeInTheDocument()
    first = [refusedOtherwise]
    await giveReason(REASON, "Record the reason and save the draft")
    await waitFor(() => expect(banner()).toHaveTextContent(CARD_REFUSED))
    await confirm()
    await asked(CAPACITY)
    await click("Confirm over-capacity and create")
    await opened("booking-new")
    expect(presses.at(-1)).toMatchObject({ confirmOverCapacity: true, adultMemberHostingReason: REASON })
  })
})
