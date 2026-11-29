// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest"
import { useEffect, type ComponentProps } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { afterEach, describe, expect, it, vi } from "vitest"
import { getAdminPage } from "@/lib/admin-hubs"
import { expectSoundOutline } from "@/lib/__tests__/support/heading-outline"

/**
 * Book on Behalf's heading outline at every step (#5216, `INV-PUB-006`): the
 * page h1, each step's card a level 2 under it (Select Dates, Add Guests,
 * Booking Summary), and what sits inside a card — the calendar's month, the
 * guest list, the summary's Guests — a level 3. The real calendar and guest
 * form render, each with a shortcut beside it so a test can move to the next
 * step without driving the calendar grid; the member picker and lodge select,
 * which draw no heading, are stubbed as lodge-date-response-ownership.test.tsx
 * stubs them.
 */

const LODGES = [
  { id: "lodge-a", name: "Lodge A" },
  { id: "lodge-b", name: "Lodge B" },
]

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
}))

vi.mock("@/hooks/use-admin-area-edit-access", async (importOriginal) => ({
  ...((await importOriginal()) as typeof import("@/hooks/use-admin-area-edit-access")),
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
  }: {
    selected?: { firstName: string } | null
    onSelect: (member: { id: string; firstName: string; lastName: string; email: string; ageTier: string }) => void
  }) =>
    selected ? (
      <div>Booking for {selected.firstName}</div>
    ) : (
      <button
        onClick={() =>
          onSelect({ id: "member-1", firstName: "Alex", lastName: "Member", email: "alex@example.test", ageTier: "ADULT" })
        }
      >
        Pick member
      </button>
    ),
}))

vi.mock("@/components/admin/non-member-contact-form", () => ({
  NonMemberContactForm: () => null,
}))

vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => ({ lodges: LODGES, loading: false, failed: false, forbidden: false, reload: vi.fn() }),
  LodgeSelect: ({ value, onChange }: { value: string | null; onChange: (lodgeId: string | null) => void }) => {
    useEffect(() => {
      if (value === null) onChange("lodge-a")
    }, [onChange, value])
    return null
  },
}))

vi.mock("@/components/booking-calendar", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/booking-calendar")
  return {
    ...actual,
    BookingCalendar: (props: ComponentProps<typeof actual.BookingCalendar>) => (
      <>
        <actual.BookingCalendar {...props} />
        <button type="button" onClick={() => void props.onDateSelect("2026-08-10", "2026-08-12")}>
          Choose dates
        </button>
      </>
    ),
  }
})

vi.mock("@/components/guest-form", async (importOriginal) => {
  const actual = (await importOriginal()) as typeof import("@/components/guest-form")
  return {
    ...actual,
    GuestForm: (props: ComponentProps<typeof actual.GuestForm>) => (
      <>
        <actual.GuestForm {...props} />
        <button
          type="button"
          onClick={() =>
            props.onGuestsChange([
              { firstName: "Alex", lastName: "Guest", ageTier: "ADULT", isMember: true },
            ] as Parameters<typeof props.onGuestsChange>[0])
          }
        >
          Add test guest
        </button>
      </>
    ),
  }
})

import AdminBookPage from "@/app/(admin)/admin/booking-desk/book/page"

function serve() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      if (url === "/api/bookings/quote") return Response.json({ totalPriceCents: 1000, guests: [] })
      if (url.includes("/api/availability/check")) {
        return Response.json({ minAvailable: 8, lodgeCapacity: 10, nightDetails: [{ occupiedBeds: 2, availableBeds: 8 }] })
      }
      if (url.includes("/api/admin/bookings/eligible-family")) return Response.json({ familyMembers: [] })
      if (url.includes("/api/payments/options")) {
        return Response.json({ methods: { internetBanking: { enabled: false } } })
      }
      return Response.json({})
    }),
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const H1 = getAdminPage("book").label

async function toDates() {
  serve()
  render(<AdminBookPage />)
  expectSoundOutline(H1)
  fireEvent.click(screen.getByRole("button", { name: "Pick member" }))
  await waitFor(() => expect(screen.getByTestId("admin-book-lodge")).toHaveTextContent("Lodge A"))
  expect(await screen.findByRole("heading", { level: 2, name: "Select Dates" })).toBeInTheDocument()
}

async function toGuests() {
  await toDates()
  fireEvent.click(screen.getByRole("button", { name: "Choose dates" }))
  expect(await screen.findByRole("heading", { level: 2, name: /^Add Guests/ })).toBeInTheDocument()
}

describe("/admin/booking-desk/book heading outline (#5216)", () => {
  it("choosing whom the booking is for, then the dates step", async () => {
    await toDates()
    // The real calendar's month heading, inside the Select Dates card.
    expect(await screen.findByRole("heading", { level: 3, name: /2026/ })).toBeInTheDocument()
    expectSoundOutline(H1)
  })

  it("the guests step", async () => {
    await toGuests()
    // The real guest form's own heading, inside the Add Guests card.
    expect(screen.getAllByRole("heading", { level: 3 })).not.toHaveLength(0)
    expectSoundOutline(H1)
  })

  it("the review step", async () => {
    await toGuests()
    fireEvent.click(screen.getByRole("button", { name: "Add test guest" }))
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    expect(await screen.findByRole("heading", { level: 2, name: "Booking Summary" })).toBeInTheDocument()
    expect(screen.getByRole("heading", { level: 3, name: "Guests" })).toBeInTheDocument()
    expectSoundOutline(H1)
  })
})
