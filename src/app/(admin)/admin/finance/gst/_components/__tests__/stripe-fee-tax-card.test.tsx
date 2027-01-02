// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { ADMIN_VIEW_ONLY_SECTION_HEADING } from "@/components/admin/view-only-action"
import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE } from "@/lib/stripe-fee-tax-treatment"

/**
 * The Stripe fee GST card (#4520): the choice loads read-only, Edit reveals
 * the two treatments and the adviser tick, Save stays off until the choice
 * changed and the tick is on, and a finance viewer who is not a Full Admin
 * sees the page's explanation rather than a control that saves.
 */

const session = vi.hoisted(() => ({
  value: {
    status: "authenticated" as "authenticated" | "loading",
    data: null as null | { user: { id: string; accessRoles: string[]; canLogin: boolean } },
  },
}))
vi.mock("next-auth/react", () => ({ useSession: () => session.value }))

import { GstPageSections } from "../gst-page-sections"
import { StripeFeeTaxCard } from "../stripe-fee-tax-card"

const fetchMock = vi.fn()

function signInAs(accessRoles: string[]) {
  session.value = { status: "authenticated", data: { user: { id: "member-1", accessRoles, canLogin: true } } }
}

function serve(
  treatment: "STRIPE_FEES" | "INPUT_GST",
  write?: { status: number; body: object },
  recordingEnabled = false,
) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (String(url).includes("club-tax")) {
      return { ok: true, status: 200, json: async () => ({ state: { periods: [], earliestChangeDate: "2026-07-02", xeroIntegration: false, xeroRevenueRates: [] } }) }
    }
    if (String(url).includes("club-gst-number")) {
      return { ok: true, status: 200, json: async () => ({ gstNumber: null }) }
    }
    if (write && init?.method === "PUT") return { ok: write.status < 300, status: write.status, json: async () => write.body }
    return { ok: true, status: 200, json: async () => ({ treatment, recordingEnabled }) }
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  serve("STRIPE_FEES")
  vi.stubGlobal("fetch", fetchMock)
  signInAs(["ADMIN"])
})

describe("the Stripe fee GST choice", () => {
  it("shows the default as read-only, and saves input GST only after the adviser tick", async () => {
    serve("STRIPE_FEES", { status: 200, body: { treatment: "INPUT_GST" } })
    render(<StripeFeeTaxCard />)
    expect(await screen.findByText(/Recording those fees is still turned off/)).toBeInTheDocument()
    expect(await screen.findByText(/stays inside the Stripe fees expense/)).toBeInTheDocument()
    expect(screen.queryByRole("radio")).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByRole("radio", { name: "Post the tax as input GST" }))
    expect(screen.getByRole("radio", { name: "Post the tax as input GST" })).toHaveAccessibleDescription(
      /Check with the club's adviser before turning input GST on\.$/,
    )
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()
    fireEvent.click(screen.getByRole("checkbox", { name: /checked this choice with the club's adviser/ }))
    expect(save).toBeEnabled()
    fireEvent.click(save)
    await waitFor(() => expect(screen.getByText(/recorded as input GST/)).toBeInTheDocument())
    const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT")
    expect(JSON.parse((put![1] as RequestInit).body as string)).toEqual({ treatment: "INPUT_GST", confirmed: true })
  })

  it("does not offer a save of the choice already stored", async () => {
    render(<StripeFeeTaxCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByRole("checkbox", { name: /adviser/ }))
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === "PUT")).toBe(false)
  })

  it("shows the server's refusal in the server's words", async () => {
    serve("STRIPE_FEES", { status: 400, body: { error: "That is already how Stripe's fee tax is recorded, so there is nothing to save." } })
    render(<StripeFeeTaxCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByRole("radio", { name: "Post the tax as input GST" }))
    fireEvent.click(screen.getByRole("checkbox", { name: /adviser/ }))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText(/nothing to save/)).toBeInTheDocument()
  })

  it("shows an unreadable GST history in the server's words", async () => {
    serve("STRIPE_FEES", { status: 503, body: { error: STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE } })
    render(<StripeFeeTaxCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByRole("radio", { name: "Post the tax as input GST" }))
    fireEvent.click(screen.getByRole("checkbox", { name: /adviser/ }))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText(STRIPE_FEE_TAX_HISTORY_UNREADABLE_MESSAGE)).toBeInTheDocument()
  })

  it("keeps some other server fault off the card", async () => {
    serve("STRIPE_FEES", { status: 503, body: { error: "connect ECONNREFUSED 10.0.0.5:5432" } })
    render(<StripeFeeTaxCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByRole("radio", { name: "Post the tax as input GST" }))
    fireEvent.click(screen.getByRole("checkbox", { name: /adviser/ }))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText("Could not save the Stripe fee GST choice.")).toBeInTheDocument()
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument()
  })

  it("asks for the previous version to have finished before saving input GST while recording is on", async () => {
    serve("STRIPE_FEES", { status: 200, body: { treatment: "INPUT_GST" } }, true)
    render(<StripeFeeTaxCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByRole("radio", { name: "Post the tax as input GST" }))
    fireEvent.click(screen.getByRole("checkbox", { name: /adviser/ }))
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()
    fireEvent.click(screen.getByRole("checkbox", { name: /previous version of this application has finished/ }))
    expect(save).toBeEnabled()
    fireEvent.click(save)
    await waitFor(() => expect(screen.getByText(/recorded as input GST/)).toBeInTheDocument())
    const put = fetchMock.mock.calls.find(([, init]) => (init as RequestInit | undefined)?.method === "PUT")
    expect(JSON.parse((put![1] as RequestInit).body as string)).toEqual({
      treatment: "INPUT_GST",
      confirmed: true,
      previousColourDrained: true,
    })
  })

  it("says recording is on only when the fee-posting switch is on", async () => {
    serve("STRIPE_FEES", undefined, true)
    render(<StripeFeeTaxCard />)
    expect(await screen.findByText(/Recording those fees is turned on/)).toBeInTheDocument()
    expect(screen.queryByText(/still turned off/)).not.toBeInTheDocument()
  })

  it("shows the server's warning when today's period is not GST-registered", async () => {
    const warning = "The period in force today is not GST-registered. A club not registered for GST cannot record input GST here, so a fee dated in an unregistered period keeps that tax on the Stripe fees leg."
    serve("STRIPE_FEES", { status: 200, body: { treatment: "INPUT_GST", warning } })
    render(<StripeFeeTaxCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.click(screen.getByRole("radio", { name: "Post the tax as input GST" }))
    fireEvent.click(screen.getByRole("checkbox", { name: /adviser/ }))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    await waitFor(() => expect(screen.getByText(/Stripe fee GST choice saved/)).toHaveTextContent(/cannot record input GST here/))
  })

  it("keeps Edit unavailable when the choice did not load, so the default is not saved over a real one", async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({ error: "nope" }) }))
    render(<StripeFeeTaxCard />)
    expect(await screen.findByText(/Could not load the Stripe fee GST choice/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
  })
})

describe("who can change it", () => {
  it("tells a finance viewer, in the card's own banner, that the change needs Full Admin", async () => {
    signInAs(["FINANCE_USER"])
    render(<StripeFeeTaxCard />)
    const banner = await screen.findByTestId("admin-view-only-banner")
    expect(banner).toHaveTextContent(ADMIN_VIEW_ONLY_SECTION_HEADING)
    expect(banner).toHaveTextContent(/needs Full Admin/)
    expect(screen.queryByText(/can view this area but cannot make changes/)).not.toBeInTheDocument()
  })

  it("shows each card's own explanation for a finance viewer, and no save", async () => {
    signInAs(["FINANCE_USER"])
    render(<GstPageSections />)
    const banners = await screen.findAllByTestId("admin-view-only-banner")
    expect(banners).toHaveLength(3)
    expect(banners[0]).toHaveTextContent(/GST history/)
    expect(banners[1]).toHaveTextContent(/GST number.*finance edit access/)
    expect(banners[2]).toHaveTextContent(ADMIN_VIEW_ONLY_SECTION_HEADING)
    expect(banners[2]).toHaveTextContent(/Stripe's fee/)
    for (const edit of screen.getAllByRole("button", { name: "Edit" })) expect(edit).toBeDisabled()
  })

  it("shows an empty banner on each card for a Full Admin", async () => {
    render(<GstPageSections />)
    await screen.findByText(/stays inside the Stripe fees expense/)
    const banners = screen.getAllByTestId("admin-view-only-banner")
    expect(banners).toHaveLength(3)
    expect(banners[0]).toBeEmptyDOMElement()
    expect(banners[1]).toBeEmptyDOMElement()
    expect(banners[2]).toBeEmptyDOMElement()
  })
})
