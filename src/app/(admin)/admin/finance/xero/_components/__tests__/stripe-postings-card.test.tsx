// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { ADMIN_VIEW_ONLY_SECTION_HEADING } from "@/components/admin/view-only-action"
import { fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render"
import { STRIPE_FEE_INPUT_GST_ADVISER_NOTE, STRIPE_FEE_TAX_TREATMENT_SUMMARY } from "@/lib/stripe-fee-tax-treatment"
import { STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE } from "@/lib/stripe-xero-posting-release"
import type { StripeXeroPostingPreview, StripeXeroPostingSettingsView } from "@/lib/stripe-xero-posting-settings"

/**
 * The "Stripe fees and payouts" card (#4997 PR 2b): it loads read-only, Edit
 * reveals the start date and the Stripe supplier contact, and a start date is
 * saved only against a preview the officer has read and ticked. While posting
 * is not released the start date stays locked with the reason shown, and the
 * contact and the preview still work. A finance viewer sees everything and can
 * run the preview, but cannot change anything.
 */

const session = vi.hoisted(() => ({
  value: {
    status: "authenticated" as "authenticated" | "loading",
    data: null as null | { user: { id: string; accessRoles: string[]; canLogin: boolean } },
  },
}))
vi.mock("next-auth/react", () => ({ useSession: () => session.value }))

import { StripePostingsCard } from "../stripe-postings-card"

const GROSS_SENTENCE =
  "Until #4621 is built, record each Stripe payment the app did not create (Payment Links, Checkout pages, dashboard charges) in Xero at its gross amount: the app posts its fee."

const SWITCH_OFF_NOTE =
  "Saving switches posting off. Anything queued but not yet sent to Xero is cancelled and is not sent if posting is switched on again, so enter it in Xero by hand."
const MOVED_LATER_NOTE =
  "Saving moves the start date later. Any fee or payout dated before the new date that is queued but not yet sent to Xero is cancelled and is not sent later, so enter it in Xero by hand."
const FULL_LISTS_NOTE =
  "Once they post, every re-dated fee and every held payout is listed in the Stripe clearing report's Xero sections, and each held payout waits under Xero Operations."

const fetchMock = vi.fn()

function signInAs(accessRoles: string[]) {
  session.value = { status: "authenticated", data: { user: { id: "member-1", accessRoles, canLogin: true } } }
}

function settingsOf(overrides: Partial<StripeXeroPostingSettingsView> = {}): StripeXeroPostingSettingsView {
  return {
    released: false,
    postFrom: null,
    stripeContact: null,
    checks: [
      { name: "Xero connected, with permission to post bank transactions", met: true },
      { name: "Stripe supplier contact", met: false },
    ],
    feeTaxTreatment: "STRIPE_FEES",
    ...overrides,
  }
}

function previewOf(overrides: Partial<StripeXeroPostingPreview> = {}): StripeXeroPostingPreview {
  return {
    postFrom: "2026-07-01",
    stripeContactId: "contact-1",
    fees: { count: 42, totalCents: 11840, earliest: "2026-07-01", latest: "2026-07-18" },
    payouts: { count: 3, totalCents: 940000, earliest: "2026-07-03", latest: "2026-07-17" },
    payoutReturns: { count: 0, totalCents: 0, earliest: null, latest: null },
    lock: { state: "read", day: "2026-07-04" },
    feeTaxTreatment: "INPUT_GST",
    redatedFees: [{ stripeId: "txn_redated", stripeDate: "2026-07-02", amountCents: 656, documentDate: "2026-07-05" }],
    redatedFeeCount: 1,
    heldTransfers: [{ stripeId: "po_held", stripeDate: "2026-07-03", amountCents: 250000, kind: "payout" }],
    heldTransferCount: 1,
    truncated: false,
    blockers: [],
    digest: "digest-1",
    ...overrides,
  }
}

type Reply = { status: number; body: unknown }
const ok = (body: unknown): Reply => ({ status: 200, body })

function serve(options: {
  settings?: StripeXeroPostingSettingsView
  preview?: (url: URL) => Reply
  write?: (body: Record<string, unknown>) => Reply
  contacts?: Array<{ contactId: string; name: string }>
} = {}) {
  let settings = options.settings ?? settingsOf()
  fetchMock.mockImplementation(async (input: string, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost")
    let reply: Reply
    if (url.pathname.endsWith("/search-contacts")) {
      reply = ok({ contacts: options.contacts ?? [{ contactId: "contact-1", name: "Stripe Payments" }] })
    } else if (init?.method === "PUT") {
      const body = JSON.parse(init.body as string) as Record<string, unknown>
      reply = options.write?.(body) ?? ok({ changed: true, postFrom: body.postFrom, stripeContactId: body.stripeContactId })
      if (reply.status < 300) {
        const stored = reply.body as { postFrom: string | null; stripeContactId: string | null }
        settings = {
          ...settings,
          postFrom: stored.postFrom,
          stripeContact: stored.stripeContactId ? { id: stored.stripeContactId, name: "Stripe Payments", state: "active" } : null,
        }
      }
    } else if (url.searchParams.has("postFrom")) {
      reply = options.preview?.(url) ?? ok({ preview: previewOf({ postFrom: url.searchParams.get("postFrom")!, stripeContactId: url.searchParams.get("stripeContactId") }) })
    } else {
      reply = ok({ settings })
    }
    return { ok: reply.status < 300, status: reply.status, json: async () => reply.body }
  })
}

function calls(method: "GET" | "PUT"): Array<{ url: URL; body: Record<string, unknown> | null }> {
  return fetchMock.mock.calls
    .filter(([, init]) => ((init as RequestInit | undefined)?.method ?? "GET") === method)
    .map(([input, init]) => ({
      url: new URL(String(input), "http://localhost"),
      body: (init as RequestInit | undefined)?.body ? (JSON.parse((init as RequestInit).body as string) as Record<string, unknown>) : null,
    }))
}

async function chooseContact() {
  // The search is debounced; only `Date` is frozen, so the real timer fires.
  fireEvent.change(screen.getByLabelText("Search Xero contacts"), { target: { value: "Stripe" } })
  fireEvent.click(await screen.findByRole("button", { name: "Choose Stripe Payments" }))
}

const RELEASED_WITH_CONTACT = settingsOf({
  released: true,
  stripeContact: { id: "contact-1", name: "Stripe Payments", state: "active" },
  checks: [{ name: "Stripe supplier contact", met: true }],
})

beforeEach(() => {
  fetchMock.mockReset()
  serve()
  vi.stubGlobal("fetch", fetchMock)
  signInAs(["FINANCE_ADMIN"])
})

describe("while posting is not released", () => {
  it("loads read-only, says why posting cannot be switched on, and shows what posting needs", async () => {
    render(<StripePostingsCard />)
    expect(await screen.findByText("Off (no start date)")).toBeInTheDocument()
    // Matched as text, never as a pattern built from the message.
    expect(screen.getByText(STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE, { exact: false })).toHaveTextContent(
      "You can choose the contact and run the preview now.",
    )
    expect(screen.queryByLabelText("Start date")).not.toBeInTheDocument()
    const needs = screen.getByRole("list", { name: "What posting needs" })
    expect(within(needs).getByText(/Xero connected/).closest("li")).toHaveTextContent("Done")
    expect(within(needs).getByText("Stripe supplier contact").closest("li")).toHaveTextContent("Missing")
  })

  it("keeps the start date locked in the editor, and still saves the Stripe supplier contact", async () => {
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    expect(screen.getByLabelText("Start date")).toBeDisabled()
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()
    await chooseContact()
    // The button chosen is gone with the list, so focus goes back to the search box.
    expect(screen.getByLabelText("Search Xero contacts")).toHaveFocus()
    expect(save).toBeEnabled()
    fireEvent.click(save)
    expect(await screen.findByText("Stripe fee and payout posting settings saved.")).toBeInTheDocument()
    // `loaded` is what the card read, so the server can refuse a save over settings changed since.
    expect(calls("PUT").map((call) => call.body)).toEqual([{ postFrom: null, stripeContactId: "contact-1", loaded: { postFrom: null, stripeContactId: null } }])
    expect(screen.getByText("Stripe Payments")).toBeInTheDocument()
    expect(screen.queryByLabelText("Start date")).not.toBeInTheDocument()
  })

  it("still runs the preview from a date of the officer's choosing", async () => {
    render(<StripePostingsCard />)
    await screen.findByText("Off (no start date)")
    const show = screen.getByRole("button", { name: "Show what would post" })
    expect(show).toBeDisabled()
    fireEvent.change(screen.getByLabelText("Preview from"), { target: { value: "2026-07-01" } })
    fireEvent.click(show)
    expect(await screen.findByText(/42 fees, \$118\.40 in total, dated 2026-07-01 to 2026-07-18/)).toBeInTheDocument()
    // One line is announced; the preview itself is not inside the live region, so it is not read out whole.
    const announced = screen.getByText("The preview from 2026-07-01 is ready, below.")
    expect(announced.closest('[role="status"]')).not.toBeNull()
    expect(screen.getByTestId("stripe-postings-preview").closest('[role="status"]')).toBeNull()
    const preview = calls("GET").find((call) => call.url.searchParams.has("postFrom"))!
    expect(preview.url.searchParams.get("postFrom")).toBe("2026-07-01")
    // Nothing to tick: a preview alone saves nothing.
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
    expect(calls("PUT")).toEqual([])
  })
})

describe("once posting is released", () => {
  it("saves a start date only after the preview is read and the gross-recording confirmation ticked", async () => {
    serve({ settings: RELEASED_WITH_CONTACT })
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    const start = screen.getByLabelText("Start date")
    expect(start).toBeEnabled()
    fireEvent.change(start, { target: { value: "2026-07-01" } })
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
    expect(await screen.findByText(/42 fees, \$118\.40 in total/)).toBeInTheDocument()
    expect(screen.getByText(/3 payouts, \$9,400\.00 in total, dated 2026-07-03 to 2026-07-17/)).toBeInTheDocument()
    expect(screen.getByText("Xero's lock date now: 2026-07-04.")).toBeInTheDocument()
    // The treatment the preview was worked out under, not the one the card loaded with: the save is checked against it.
    expect(screen.getByText(`GST on the fees: ${STRIPE_FEE_TAX_TREATMENT_SUMMARY.INPUT_GST}`)).toBeInTheDocument()
    const redated = screen.getByRole("table", { name: "Fees to be re-dated (1): check each for a hand-typed twin" })
    expect(within(redated).getByRole("row", { name: /txn_redated 2026-07-02 2026-07-05 \$6\.56/ })).toBeInTheDocument()
    const held = screen.getByRole("table", { name: 'Payouts to be held as "period locked" (1)' })
    expect(within(held).getByRole("row", { name: /po_held payout 2026-07-03 \$2,500\.00/ })).toBeInTheDocument()
    expect(save).toBeDisabled()

    const tick = screen.getByRole("checkbox")
    expect(tick.closest("div")).toHaveTextContent(`I have read the preview. ${GROSS_SENTENCE}`)
    fireEvent.click(tick)
    expect(save).toBeEnabled()
    fireEvent.click(save)
    expect(await screen.findByText("Stripe fee and payout posting settings saved.")).toBeInTheDocument()
    expect(calls("PUT").map((call) => call.body)).toEqual([
      { postFrom: "2026-07-01", stripeContactId: "contact-1", loaded: { postFrom: null, stripeContactId: "contact-1" }, confirmed: true, previewDigest: "digest-1" },
    ])
    expect(screen.getByText("On: fees and payouts dated 2026-07-01 or later post to Xero")).toBeInTheDocument()
  })

  it("drops the preview and the tick when the start date changes after it was read", async () => {
    serve({ settings: RELEASED_WITH_CONTACT })
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-07-01" } })
    fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
    fireEvent.click(await screen.findByRole("checkbox"))
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled()
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-07-02" } })
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
    expect(screen.queryByText(/42 fees/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
    // The new date's preview starts unticked.
    fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
    expect(await screen.findByRole("checkbox")).not.toBeChecked()
  })

  it("lists why a start date cannot be saved, and offers no confirmation to tick", async () => {
    serve({
      settings: RELEASED_WITH_CONTACT,
      preview: (url) => ok({ preview: previewOf({ postFrom: url.searchParams.get("postFrom")!, blockers: ["Set these first: Stripe fees account mapping (STRIPE_FEES)."] }) }),
    })
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-07-01" } })
    fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
    expect(await screen.findByText("Set these first: Stripe fees account mapping (STRIPE_FEES).")).toBeInTheDocument()
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })

  it("shows a stale preview's refusal in the server's words and asks for the preview again", async () => {
    const stale = "What would post has changed since the preview was read. Read the new preview, then save again."
    serve({ settings: RELEASED_WITH_CONTACT, write: () => ({ status: 409, body: { error: stale, reasons: [stale] } }) })
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-07-01" } })
    fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
    fireEvent.click(await screen.findByRole("checkbox"))
    fireEvent.click(screen.getByRole("button", { name: "Save" }))
    expect(await screen.findByText(stale)).toBeInTheDocument()
    await waitFor(() => expect(screen.queryByRole("checkbox")).not.toBeInTheDocument())
    expect(screen.getByLabelText("Start date")).toHaveValue("2026-07-01")
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled()
  })

  it("switches posting off without a preview", async () => {
    serve({ settings: { ...RELEASED_WITH_CONTACT, postFrom: "2026-07-01" } })
    render(<StripePostingsCard />)
    expect(await screen.findByText("On: fees and payouts dated 2026-07-01 or later post to Xero")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    expect(screen.queryByText(/is cancelled/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Clear the start date" }))
    expect(screen.getByLabelText("Start date")).toHaveFocus()
    // Saving cancels what is queued, for good: the line by Save says so before it is pressed.
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toHaveAccessibleDescription(SWITCH_OFF_NOTE)
    fireEvent.click(save)
    expect(await screen.findByText("Off (no start date)")).toBeInTheDocument()
    expect(screen.queryByText(SWITCH_OFF_NOTE)).not.toBeInTheDocument()
    expect(calls("PUT").map((call) => call.body)).toEqual([{ postFrom: null, stripeContactId: "contact-1", loaded: { postFrom: "2026-07-01", stripeContactId: "contact-1" } }])
  })

  it("warns by Save that a later start date cancels what is queued before it, and says nothing for an earlier one", async () => {
    serve({ settings: { ...RELEASED_WITH_CONTACT, postFrom: "2026-07-01" } })
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    const start = screen.getByLabelText("Start date")
    fireEvent.change(start, { target: { value: "2026-07-05" } })
    expect(screen.getByRole("button", { name: "Save" })).toHaveAccessibleDescription(MOVED_LATER_NOTE)
    fireEvent.change(start, { target: { value: "2026-06-20" } })
    expect(screen.queryByText(/is cancelled/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Save" })).not.toHaveAccessibleDescription()
  })

  it("says a capped preview's counts are minimums, and where every re-dated fee and held payout is listed", async () => {
    serve({
      settings: RELEASED_WITH_CONTACT,
      preview: (url) => ok({ preview: previewOf({ postFrom: url.searchParams.get("postFrom")!, truncated: true, redatedFeeCount: 250, heldTransferCount: 1 }) }),
    })
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-07-01" } })
    fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
    expect(await screen.findByText(/every count here is a minimum and the lists below may not be complete/)).toHaveTextContent(FULL_LISTS_NOTE)
    expect(screen.getByText("Showing the first 1.", { exact: false })).toHaveTextContent(`Showing the first 1. ${FULL_LISTS_NOTE}`)
  })

  it.each([
    ["a prerequisite is missing", { checks: [{ name: "Stripe fees account mapping (STRIPE_FEES)", met: false }] }],
    ["the contact is no longer active", { stripeContact: { id: "contact-1", name: "Stripe Payments", state: "inactive" as const } }],
  ])("does not say plain On when %s", async (_why, overrides) => {
    serve({ settings: { ...RELEASED_WITH_CONTACT, postFrom: "2026-07-01", ...overrides } })
    render(<StripePostingsCard />)
    expect(await screen.findByText("On from 2026-07-01, but something posting needs is missing: see below")).toBeInTheDocument()
    expect(screen.queryByText(/^On: fees and payouts/)).not.toBeInTheDocument()
  })
})

describe("the rest of the card", () => {
  it("shows the fee GST treatment in force, the adviser sentence and the way to the GST page, with no tax control", async () => {
    render(<StripePostingsCard />)
    expect(await screen.findByText(/stays inside the Stripe fees expense/)).toHaveTextContent(STRIPE_FEE_INPUT_GST_ADVISER_NOTE)
    expect(screen.getByRole("link", { name: "Change it on the GST page" })).toHaveAttribute("href", "/admin/finance/gst")
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    expect(screen.queryByRole("radio")).not.toBeInTheDocument()
  })

  it("drops the adviser sentence once input GST is already on: there is nothing left to turn on", async () => {
    serve({ settings: settingsOf({ feeTaxTreatment: "INPUT_GST" }) })
    render(<StripePostingsCard />)
    expect(await screen.findByText(/recorded as input GST, separate from the fee/)).toBeInTheDocument()
    expect(screen.queryByText(/Check with the club's adviser/)).not.toBeInTheDocument()
    expect(screen.getByRole("link", { name: "Change it on the GST page" })).toBeInTheDocument()
  })

  it("says so when the chosen contact is no longer active in Xero", async () => {
    serve({ settings: settingsOf({ stripeContact: { id: "contact-1", name: "Stripe Payments", state: "inactive" } }) })
    render(<StripePostingsCard />)
    expect(await screen.findByText(/Stripe Payments/)).toBeInTheDocument()
    expect(screen.getByText(/is not active in Xero/)).toBeInTheDocument()
  })

  it("returns focus to Edit after Cancel, and restores what was saved", async () => {
    serve({ settings: RELEASED_WITH_CONTACT })
    render(<StripePostingsCard />)
    const edit = await screen.findByRole("button", { name: "Edit" })
    edit.focus()
    fireEvent.click(edit)
    fireEvent.change(screen.getByLabelText("Start date"), { target: { value: "2026-07-01" } })
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    await waitFor(() => expect(screen.getByRole("button", { name: "Edit" })).toHaveFocus())
    expect(screen.getByText("Off (no start date)")).toBeInTheDocument()
    expect(screen.getByRole("region", { name: "Stripe fees and payouts" })).toBeInTheDocument()
  })

  it("moves focus to the contact search when a button that removes itself is pressed and the start date is locked", async () => {
    serve({ settings: settingsOf({ postFrom: "2026-07-01", stripeContact: { id: "contact-1", name: "Stripe Payments", state: "active" } }) })
    render(<StripePostingsCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    const search = screen.getByLabelText("Search Xero contacts")
    fireEvent.click(screen.getByRole("button", { name: "Remove the contact" }))
    expect(screen.queryByRole("button", { name: "Remove the contact" })).not.toBeInTheDocument()
    expect(search).toHaveFocus()
    search.blur()
    // The start date is disabled while posting is not released, so it cannot take focus.
    fireEvent.click(screen.getByRole("button", { name: "Clear the start date" }))
    expect(screen.queryByRole("button", { name: "Clear the start date" })).not.toBeInTheDocument()
    expect(search).toHaveFocus()
  })

  it("keeps Edit unavailable when the settings did not load", async () => {
    fetchMock.mockImplementation(async () => ({ ok: false, status: 500, json: async () => ({ error: "connect ECONNREFUSED" }) }))
    render(<StripePostingsCard />)
    expect(await screen.findByText("Could not load the Stripe fee and payout posting settings.")).toBeInTheDocument()
    expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
    // The card is not a dead end: the read can be tried again in place.
    serve()
    fireEvent.click(screen.getByRole("button", { name: "Try loading again" }))
    expect(await screen.findByText("Off (no start date)")).toBeInTheDocument()
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled()
  })
})

describe("who can change it", () => {
  it("tells a finance viewer once, in the banner, and keeps every control that saves off", async () => {
    signInAs(["FINANCE_USER"])
    render(<StripePostingsCard />)
    await screen.findByText("Off (no start date)")
    const banner = screen.getByTestId("admin-view-only-banner")
    expect(banner).toHaveTextContent(ADMIN_VIEW_ONLY_SECTION_HEADING)
    expect(banner).toHaveTextContent(/Finance edit access is required/)
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument()
  })

  it("still lets a finance viewer run the preview, which saves nothing", async () => {
    signInAs(["FINANCE_USER"])
    render(<StripePostingsCard />)
    await screen.findByText("Off (no start date)")
    fireEvent.change(screen.getByLabelText("Preview from"), { target: { value: "2026-07-01" } })
    fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
    expect(await screen.findByText(/42 fees/)).toBeInTheDocument()
    expect(calls("PUT")).toEqual([])
  })

  it("renders an empty banner for an officer who can edit", async () => {
    render(<StripePostingsCard />)
    await screen.findByText("Off (no start date)")
    expect(screen.getByTestId("admin-view-only-banner")).toBeEmptyDOMElement()
  })
})
