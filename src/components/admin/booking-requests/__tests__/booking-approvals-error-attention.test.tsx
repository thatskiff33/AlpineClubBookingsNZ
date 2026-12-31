// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import type { ReactNode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import { toast } from "sonner"

import { BookingApprovalsPanel } from "../booking-approvals-panel"
import { expectRecoveryAlertToHoldFocus } from "@/lib/__tests__/helpers/focus"
import { adminHref } from "@/lib/admin-hubs"

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ replace: vi.fn(), push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(),
}))

vi.mock("next/link", () => ({
  default: ({ children, href }: { children: ReactNode; href: string }) => (
    <a href={href}>{children}</a>
  ),
}))

vi.mock("sonner", () => ({ toast: { success: vi.fn(), warning: vi.fn() } }))

const booking = {
  id: "booking-1",
  checkIn: "2026-08-10",
  checkOut: "2026-08-12",
  status: "AWAITING_REVIEW",
  finalPriceCents: 12000,
  memberReviewJustification: "No adult host is available.",
  adminReviewStatus: "PENDING",
  adminReviewNotes: null,
  adminReviewedAt: null,
  createdAt: "2026-08-01T00:00:00.000Z",
  noEmails: false,
  holdsBeds: true,
  draftExpiresAt: null,
  member: {
    id: "member-1",
    firstName: "Riley",
    lastName: "Chen",
    email: "riley@example.org",
  },
  adminReviewedBy: null,
  guests: [
    {
      id: "guest-1",
      firstName: "Riley",
      lastName: "Chen",
      ageTier: "YOUTH",
      isMember: true,
    },
  ],
}

describe("BookingApprovalsPanel action error attention (#2597)", () => {
  const originalScrollIntoView = HTMLElement.prototype.scrollIntoView
  let scrollIntoView: ReturnType<typeof vi.fn>

  beforeEach(() => {
    scrollIntoView = vi.fn()
    Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
      configurable: true,
      value: scrollIntoView,
    })
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [booking] }),
    }) as unknown as typeof fetch
  })

  afterEach(() => {
    if (originalScrollIntoView) {
      Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
        configurable: true,
        value: originalScrollIntoView,
      })
    } else {
      delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView
    }
  })

  it("keeps the alert mounted and focuses a decision failure", async () => {
    render(<BookingApprovalsPanel />)

    const alert = document.getElementById("booking-approvals-error")
    expect(alert).toHaveAttribute("role", "alert")
    expect(alert).toBeEmptyDOMElement()
    expect(alert).toHaveClass("sr-only")

    fireEvent.click(
      await screen.findByRole("button", { name: "Reject and cancel" }),
    )

    await waitFor(() =>
      expect(alert).toHaveTextContent(/add admin notes before rejecting/i),
    )
    await expectRecoveryAlertToHoldFocus(alert)
    expect(scrollIntoView).toHaveBeenCalledWith({
      behavior: "smooth",
      block: "center",
    })
  })

  it("retains ordinary recorded-rejection recovery, suppresses stale reject, and links back to the queue", async () => {
    let reviewReads = 0
    const secondBooking = {
      ...booking,
      id: "booking-2",
      member: {
        ...booking.member,
        id: "member-2",
        firstName: "Jordan",
        lastName: "Singh",
        email: "jordan@example.org",
      },
    }
    global.fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.startsWith("/api/admin/booking-reviews?")) {
        reviewReads += 1
        if (reviewReads === 1) {
          return {
            ok: true,
            json: async () => ({ data: [booking, secondBooking] }),
          } as Response
        }
        return {
          ok: false,
          json: async () => ({ error: "refresh unavailable" }),
        } as Response
      }
      if (url === "/api/admin/bookings/booking-1/review" && init?.method === "PATCH") {
        return {
          ok: false,
          status: 500,
          json: async () => ({
            error: "private database detail",
            reviewRecorded: true,
            cancellationStatusUnconfirmed: true,
          }),
        } as Response
      }
      throw new Error(`Unexpected request: ${url}`)
    }) as typeof fetch

    render(<BookingApprovalsPanel />)
    const notes = await screen.findAllByPlaceholderText(/Explain your decision/i)
    fireEvent.change(
      notes[0],
      { target: { value: "No eligible adult host." } },
    )
    fireEvent.click(screen.getAllByRole("button", { name: "Reject and cancel" })[0])
    fireEvent.click(
      await screen.findByRole("button", { name: "Reject and email member" }),
    )

    const recoveryAlert = document.getElementById("booking-approvals-recovery")
    const actionAlert = document.getElementById("booking-approvals-error")
    await waitFor(() =>
      expect(recoveryAlert).toHaveTextContent(/rejection was recorded/i),
    )
    expect(recoveryAlert).toHaveTextContent(/cancellation status could not be confirmed/i)
    expect(recoveryAlert).toHaveTextContent(/could not be refreshed/i)
    expect(recoveryAlert).not.toHaveTextContent("private database detail")
    await expectRecoveryAlertToHoldFocus(recoveryAlert)
    expect(screen.queryByText("Riley Chen")).not.toBeInTheDocument()
    const recoveryLink = screen.getByRole("link", { name: "Open affected booking" })
    expect(recoveryLink).toHaveAttribute(
      "href",
      `/bookings/booking-1?returnTo=${encodeURIComponent(adminHref("booking-requests"))}`,
    )

    fireEvent.click(screen.getByRole("button", { name: "Reject and cancel" }))
    await waitFor(() =>
      expect(actionAlert).toHaveTextContent(/add admin notes before rejecting/i),
    )
    await expectRecoveryAlertToHoldFocus(actionAlert)
    expect(recoveryAlert).toHaveTextContent(/rejection was recorded/i)
  })
})

describe("BookingApprovalsPanel when approval gives no beds back (ALP-1255)", () => {
  const NOT_TOLD =
    "Booking approved, but the lodge no longer has enough beds for it, so it holds none. Payment will be refused until it has beds. Open the booking to cancel it, or hold capacity once beds are free. Overbook only if every other party on those nights has paid and the lodge can sleep everyone."

  function stubReview(answer: object, noEmails = false) {
    global.fetch = vi.fn(async (_input: string | URL | Request, init?: RequestInit) =>
      Response.json(
        init?.method === "PATCH"
          ? { success: true, decision: "APPROVED", ...answer }
          : { data: [{ ...booking, noEmails }] },
      ),
    ) as typeof fetch
  }

  async function approve(choice: string) {
    render(<BookingApprovalsPanel />)
    fireEvent.click(await screen.findByRole("button", { name: "Approve" }))
    fireEvent.click(await screen.findByRole("button", { name: choice }))
  }

  beforeEach(() => {
    vi.mocked(toast.success).mockClear()
    vi.mocked(toast.warning).mockClear()
  })

  it.each([
    ["the email was sent", "Approve and email member", false, NOT_TOLD],
    ["the officer chose not to email", "Approve without emailing", false, `${NOT_TOLD} The member was not emailed.`],
    [
      "the booking's emails are off",
      "Approve booking",
      true,
      `${NOT_TOLD} Emails are off for this booking, so nothing was sent — the withheld messages are listed on the booking.`,
    ],
  ])("keeps a warning on screen, linked to the booking, when %s", async (_when, choice, noEmails, words) => {
    stubReview({ bedsNotGivenBack: true }, noEmails)
    await approve(choice)

    await waitFor(() => expect(toast.warning).toHaveBeenCalledTimes(1))
    const [message, options] = vi.mocked(toast.warning).mock.calls[0]
    expect(message).toBe(words)
    expect(options).toMatchObject({ duration: Infinity, closeButton: true })
    expect(toast.success).not.toHaveBeenCalled()

    render(<>{options?.description as ReactNode}</>)
    expect(screen.getByRole("link", { name: "Open booking" })).toHaveAttribute(
      "href",
      `/bookings/booking-1?returnTo=${encodeURIComponent(adminHref("booking-requests"))}`,
    )
  })

  it("shows the nights and price released from the waitlist, on a warning too", async () => {
    const released = { checkIn: "2026-09-03", checkOut: "2026-09-04", priceCents: 5000 }
    const words = "The booking is for 3 Sept 2026 to 4 Sept 2026, at $50.00."
    stubReview(released)
    await approve("Approve and email member")
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith(`Booking approved. ${words}`))
    cleanup()
    stubReview({ ...released, bedsNotGivenBack: true })
    await approve("Approve and email member")
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining(words), expect.anything()))
  })

  it.each([
    ["not_sent", "the approval email could not be sent"],
    ["contact_club", "Contact the member to arrange payment"],
  ])("warns officers about %s", async (approvalEmail, message) => {
    stubReview({ approvalEmail })
    await approve("Approve and email member")
    await waitFor(() => expect(toast.warning).toHaveBeenCalledWith(expect.stringContaining(message), expect.anything()))
  })

  it("says only that it was approved when its beds are safe", async () => {
    stubReview({})
    await approve("Approve and email member")

    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Booking approved."))
    expect(toast.warning).not.toHaveBeenCalled()
  })
})

describe("BookingApprovalsPanel on a booking that holds no beds (ALP-1283)", () => {
  const NO_BEDS =
    "No beds are held for this booking. Approving it does not give it any, and it can only be paid if the lodge has room then."
  const show = async (row: Record<string, unknown>) => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ ...booking, ...row }] }),
    }) as unknown as typeof fetch
    render(<BookingApprovalsPanel />)
    await screen.findByText("Guests on this booking")
    return screen.queryByTestId("review-no-beds")
  }

  it("tells the officer so, and when a draft is deleted", async () => {
    const note = await show({ status: "DRAFT", holdsBeds: false, draftExpiresAt: "2026-08-04T00:00:00.000Z" })
    expect(note).toHaveTextContent(NO_BEDS)
    expect(note).toHaveTextContent(/This draft is deleted after .*2026.* unless it has been paid by then, even if nobody has decided it\./)
  })

  it("never heads the site's own words as the member's reason (ALP-1385)", async () => {
    await show({ memberReviewJustification: "Automatic: a child had no adult." })
    expect(screen.getByText("Reason recorded")).toBeInTheDocument()
    expect(screen.queryByText(/Member's reason/)).toBeNull()
  })

  it("names no deletion for a booking that is not a draft", async () => {
    const note = await show({ status: "PAYMENT_PENDING", holdsBeds: false })
    expect(note).toHaveTextContent(NO_BEDS)
    expect(note).not.toHaveTextContent("deleted")
  })

  it.each([
    ["WAITLISTED", "it stays on the waitlist. It can only be paid after the member accepts an offer, or an officer confirms it by hand."],
    ["WAITLIST_OFFERED", "does not give it any or accept the offer. It can only be paid after the member accepts the offer, or an officer confirms it by hand."],
  ])("says a %s booking needs an accepted offer, not only room", async (status, sentence) => {
    const note = await show({ status, holdsBeds: false })
    expect(note).toHaveTextContent(sentence)
    expect(note).not.toHaveTextContent("if the lodge has room then")
  })

  it.each([
    ["still holds its beds", {}],
    ["is already decided", { status: "DRAFT", holdsBeds: false, adminReviewStatus: "APPROVED" }],
  ])("says nothing about one that %s", async (_name, row) => {
    expect(await show(row)).toBeNull()
  })
})
