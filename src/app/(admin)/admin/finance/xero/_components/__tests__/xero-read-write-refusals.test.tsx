// @vitest-environment jsdom

/**
 * The Stripe fee card's two reads and the contact import read a refused reply
 * the one way every admin screen does (#5347). A worded 403 keeps its own
 * sentence; a bare 403 is the shared save reason on the import (a write) and the
 * Finance view sentence on a read, never the raw word "Forbidden"; a 4xx shows
 * the route's sentence; the card's reads answer a 5xx with their own message and
 * the import, whose route words its 5xx for the officer, keeps the route's.
 */

import "@testing-library/jest-dom/vitest"
import type { ReactNode } from "react"
import { afterEach, describe, expect, it, vi } from "vitest"

import { adminHref } from "@/lib/admin-hubs"
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render"
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryAnsweredRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
  itWordsARefusedMemberSearch,
} from "@/lib/__tests__/support/failed-write-cases"
import { MEMBER_SEARCH_FORBIDDEN_REASON } from "@/hooks/member-search-refusal"
import { financeViewForbidden } from "../../../_lib/finance-refusals"

const session = vi.hoisted(() => ({
  value: {
    status: "authenticated" as "authenticated" | "loading",
    data: { user: { id: "member-1", accessRoles: ["FINANCE_ADMIN"], canLogin: true } } as null | {
      user: { id: string; accessRoles: string[]; canLogin: boolean }
    },
  },
}))
vi.mock("next-auth/react", () => ({ useSession: () => session.value }))

vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => <span />,
}))

import { ContactSyncPanel } from "../contact-sync-panel"
import { StripePostingsCard } from "../stripe-postings-card"

type Answer = () => Response | Promise<Response>

const SETTINGS = {
  released: false,
  postFrom: null,
  stripeContact: null,
  checks: [{ name: "Stripe supplier contact", met: false }],
  feeTaxTreatment: "STRIPE_FEES",
}

/** The card loads its settings; `answer` is the reply to the preview or the contact search. */
function stubStripe(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = new URL(String(input), "http://localhost")
      if (url.pathname.endsWith("/search-contacts") || url.searchParams.has("postFrom")) return answer()
      return Response.json({ settings: SETTINGS })
    }),
  )
}

async function showPreview(answer: Answer) {
  stubStripe(answer)
  render(<StripePostingsCard />)
  await screen.findByText("Off (no start date)")
  fireEvent.change(screen.getByLabelText("Preview from"), { target: { value: "2026-07-01" } })
  fireEvent.click(screen.getByRole("button", { name: "Show what would post" }))
}

async function searchContacts(answer: Answer) {
  stubStripe(answer)
  render(<StripePostingsCard />)
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
  fireEvent.change(screen.getByLabelText("Search Xero contacts"), { target: { value: "Stripe" } })
}

const CONTACT = { contactId: "xero-1", name: "Riley Chen", firstName: "Riley", lastName: "Chen", email: "riley@example.org", canImportAsMember: true }

function renderSyncPanel() {
  render(
    <ContactSyncPanel
      connected
      currentXeroPath={`${adminHref("xero")}?section=contactSync`}
      open
      onToggle={vi.fn()}
      clubName="Test Club"
      syncing={null}
      setSyncing={vi.fn()}
      setSyncResult={vi.fn()}
      onMessage={vi.fn()}
      onRefreshOperations={vi.fn()}
      onRefreshDiagnostics={vi.fn()}
    />,
  )
  fireEvent.change(screen.getByPlaceholderText(/Search local members and Xero contacts/i), { target: { value: "Riley" } })
}

async function searchMembers(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) =>
      String(input).startsWith("/api/admin/members?") ? answer() : Response.json({ contacts: [] }),
    ),
  )
  renderSyncPanel()
}

async function importContact(answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string) => {
      const url = String(input)
      if (url.startsWith("/api/admin/members?")) return Response.json({ members: [] })
      if (url.startsWith("/api/admin/xero/search-contacts?")) return Response.json({ contacts: [CONTACT] })
      return answer()
    }),
  )
  renderSyncPanel()
  fireEvent.click(await screen.findByRole("button", { name: "Import" }, { timeout: 5000 }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("the Stripe fee card's reads", () => {
  describe.each([
    ["the preview", showPreview, "Could not work out what would post. Try again.", financeViewForbidden("what would post")],
    ["the contact search", searchContacts, "Could not search Xero contacts.", financeViewForbidden("Xero contacts")],
  ] as const)("%s", (_name, submit, fallback, viewForbidden) => {
    itWordsABareForbiddenLoad({ submit, viewForbidden })
    itKeepsAWordedForbiddenLoad({ submit })
    itShowsEveryAnsweredRefusal({ submit, fallback })
  })
})

describe("the contact sync panel's member search", () => {
  // Finance admins open this panel, and the search route needs Membership view.
  itWordsABareForbiddenLoad({ submit: searchMembers, viewForbidden: MEMBER_SEARCH_FORBIDDEN_REASON })
  itKeepsAWordedForbiddenLoad({ submit: searchMembers })
  itWordsARefusedMemberSearch({ submit: searchMembers })
  itShowsEveryAnsweredRefusal({ submit: searchMembers, fallback: "Failed to search members" })

  const signInPage = () => new Response("<html>Sign in</html>", { status: 200, headers: { "content-type": "text/html" } })

  it.each([
    ["an HTML page with a 200 status", signInPage],
    ["a dropped connection", () => Promise.reject(new TypeError("Failed to fetch"))],
  ] as Array<[string, Answer]>)("shows the panel's own sentence for %s, and no 'no matches'", async (_label, answer) => {
    await searchMembers(answer)
    expect(await screen.findAllByText("Failed to search members")).not.toHaveLength(0)
    expect(screen.queryByText(/Failed to fetch|JSON|Unexpected token/)).not.toBeInTheDocument()
    expect(screen.queryByText(/No matching/)).not.toBeInTheDocument()
  })

  it("shows the Xero contact search's own sentence for an HTML page with a 200 status", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => (String(input).startsWith("/api/admin/members?") ? Response.json({ members: [] }) : signInPage())),
    )
    renderSyncPanel()
    expect(await screen.findAllByText("Failed to search Xero contacts")).not.toHaveLength(0)
    expect(screen.queryByText(/JSON|Unexpected token/)).not.toBeInTheDocument()
  })

  it("still says there are no matches when both searches answered with none", async () => {
    await searchMembers(() => Response.json({ members: [] }))
    expect(await screen.findByText(/No matching local members/)).toBeInTheDocument()
  })
})

describe("importing a Xero contact as a member", () => {
  itWordsA403Save({ submit: importContact })

  it("shows the route's own sentence for a 4xx", async () => {
    await importContact(() => Response.json({ error: "That member name already exists." }, { status: 409 }))
    expect(await screen.findAllByText("That member name already exists.")).not.toHaveLength(0)
  })

  it("keeps the route's worded 5xx (Xero's own sentence), and shows the card's message for an HTML page", async () => {
    const sentence = "Xero is temporarily unavailable (HTTP 503). Try again shortly."
    await importContact(() => Response.json({ error: sentence }, { status: 502 }))
    expect(await screen.findAllByText(sentence)).not.toHaveLength(0)
    cleanup()
    await importContact(() => new Response("<html>Bad Gateway</html>", { status: 502, headers: { "content-type": "text/html" } }))
    expect(await screen.findAllByText("Failed to import Xero contact")).not.toHaveLength(0)
  })
})
