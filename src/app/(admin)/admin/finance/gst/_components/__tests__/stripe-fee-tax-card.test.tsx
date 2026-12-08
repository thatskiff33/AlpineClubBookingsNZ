// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { ADMIN_VIEW_ONLY_SECTION_HEADING } from "@/components/admin/view-only-action"
import { ADMIN_FULL_ADMIN_ONLY_ACTION_REASON } from "@/hooks/use-admin-area-edit-access"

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

  it("says recording is on only when the fee-posting switch is on", async () => {
    serve("STRIPE_FEES", undefined, true)
    render(<StripeFeeTaxCard />)
    expect(await screen.findByText(/Recording those fees is turned on/)).toBeInTheDocument()
    expect(screen.queryByText(/still turned off/)).not.toBeInTheDocument()
  })

  it("keeps Edit unavailable when the choice did not load, so the default is not saved over a real one", async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({ error: "nope" }) }))
    render(<StripeFeeTaxCard />)
    expect(await screen.findByText(/Could not load the Stripe fee GST choice/)).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
  })
})

describe("who can change it", () => {
  it("tells a finance viewer who opens the card on its own that the change needs Full Admin", async () => {
    signInAs(["FINANCE_USER"])
    render(<StripeFeeTaxCard />)
    expect(await screen.findByText(ADMIN_FULL_ADMIN_ONLY_ACTION_REASON)).toBeInTheDocument()
    expect(screen.queryByText(/can view this area but cannot make changes/)).not.toBeInTheDocument()
  })

  it("shows one explanation for a finance viewer, covering both cards, and no save", async () => {
    signInAs(["FINANCE_USER"])
    render(<GstPageSections />)
    const banners = await screen.findAllByTestId("admin-view-only-banner")
    expect(banners).toHaveLength(1)
    expect(banners[0]).toHaveTextContent(ADMIN_VIEW_ONLY_SECTION_HEADING)
    expect(banners[0]).toHaveTextContent(/Stripe's fee/)
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
  })

  it("shows a single empty banner for a Full Admin", async () => {
    render(<GstPageSections />)
    await screen.findByText(/stays inside the Stripe fees expense/)
    const banners = screen.getAllByTestId("admin-view-only-banner")
    expect(banners).toHaveLength(1)
    expect(banners[0]).toBeEmptyDOMElement()
  })
})
