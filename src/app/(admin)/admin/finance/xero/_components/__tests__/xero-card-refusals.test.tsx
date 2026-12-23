// @vitest-environment jsdom

/**
 * The Xero page's tax cards read a refused load or save the one way every admin
 * screen does (#5347). A worded 403 keeps its own sentence; a bare 403 is the
 * Full-Admin sentence (the tax category writes are Full Admin) or the shared
 * save reason (resuming the GST overrides is finance edit) on a write, and the
 * card's own Finance view sentence on a load, never the raw word "Forbidden";
 * a 4xx shows the route's sentence and a 5xx, or a request that never gets an
 * answer, the card's own message. Wording only: each request is the one the
 * card always made.
 */

import "@testing-library/jest-dom/vitest"
import { afterEach, describe, expect, it, vi } from "vitest"

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render"
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsA403Save,
  itWordsABareForbiddenLoad,
  itWordsAFullAdminWrite,
} from "@/lib/__tests__/support/failed-write-cases"
import { TAX_CATEGORIES_VIEW_FORBIDDEN, TAX_OVERRIDES_VIEW_FORBIDDEN } from "../../../_lib/finance-refusals"

const session = vi.hoisted(() => ({
  value: {
    status: "authenticated" as "authenticated" | "loading",
    data: null as null | { user: { id: string; accessRoles: string[]; canLogin: boolean } },
  },
}))
vi.mock("next-auth/react", () => ({ useSession: () => session.value }))

// Render the design-system Select as a native <select> so its options are reachable from the test.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (value: string) => void; children?: React.ReactNode }) => (
    <select aria-label="Xero tax rate" value={value} onChange={(event) => onValueChange?.(event.target.value)}>
      <option value="">Choose</option>
      {children}
    </select>
  ),
  SelectContent: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectItem: ({ value, children }: { value: string; children?: React.ReactNode }) => <option value={value}>{children}</option>,
}))

import { TaxCategoryMappingCard } from "../tax-category-mapping-card"
import { XeroTaxOverridePauseCard } from "../xero-tax-override-pause-card"

type Answer = () => Response | Promise<Response>

const category = (key: string, label: string, overrides: Record<string, unknown> = {}) => ({
  key,
  label,
  description: `${label} lines`,
  noSenderYet: null,
  source: "mapping",
  taxType: null,
  otherOrganisation: false,
  problem: null,
  ...overrides,
})
const TAX_STATE = {
  connected: true,
  registeredNowOrLater: true,
  registeredToday: true,
  categories: [category("EXEMPT", "Exempt", { taxType: "EXEMPTOUTPUT" })],
  rates: [
    { taxType: "EXEMPTOUTPUT", name: "Exempt Income", rateBasisPoints: 0, active: true, revenue: true, expenses: false },
    { taxType: "NONE", name: "No GST", rateBasisPoints: 0, active: true, revenue: true, expenses: false },
  ],
}
const FLAGGED = {
  invoices: [{ id: "m1", createdAt: "2026-07-01T00:00:00.000Z", bookingId: "booking-abcdef12", documentRole: null, providerInvoiceId: "inv_1", invoiceNumber: "INV-0042",
    documentKind: "CREATE", lines: [{ index: 0, sentCents: 1044, xeroCents: 1043 }] }],
  problem: "Xero changed the GST on 1 invoice.",
}

/** `answer` stands in for a write's reply; a load is answered with `loaded`. */
function stubFetch(loaded: unknown, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) => (init?.method ? answer() : Response.json(loaded))),
  )
}

function signInAs(accessRoles: string[]) {
  session.value = { status: "authenticated", data: { user: { id: "member-1", accessRoles, canLogin: true } } }
}

async function saveTaxCategory(answer: Answer) {
  signInAs(["ADMIN"])
  stubFetch({ state: TAX_STATE }, answer)
  render(<TaxCategoryMappingCard />)
  fireEvent.click(await screen.findByRole("button", { name: "Map Exempt" }))
  fireEvent.change(screen.getByLabelText("Xero tax rate"), { target: { value: "NONE" } })
  fireEvent.click(screen.getByRole("button", { name: "Save Exempt" }))
}

async function resumeOverrides(answer: Answer) {
  signInAs(["ADMIN"])
  stubFetch(FLAGGED, answer)
  render(<XeroTaxOverridePauseCard />)
  fireEvent.click(await screen.findByRole("checkbox", { name: "I've checked these in Xero" }))
  fireEvent.change(screen.getByLabelText("What you found"), { target: { value: "Xero rounded line 1 down" } })
  fireEvent.click(screen.getByRole("button", { name: "I've checked these, resume" }))
}

/** A load answered by `answer`, so a refused load is what the card shows. */
async function loadTaxCategories(answer: Answer) {
  signInAs(["ADMIN"])
  vi.stubGlobal("fetch", vi.fn(async () => answer()))
  render(<TaxCategoryMappingCard />)
}

async function loadOverrides(answer: Answer) {
  signInAs(["ADMIN"])
  vi.stubGlobal("fetch", vi.fn(async () => answer()))
  render(<XeroTaxOverridePauseCard />)
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("the tax categories card", () => {
  describe("a refused save", () => {
    const failure = { submit: saveTaxCategory, fallback: "Could not save the tax category." }
    itWordsAFullAdminWrite(failure)
    itShowsEveryRefusal(failure)

    it("keeps the route's own 503 sentence, which says what the officer can do", async () => {
      const sentence = "Another update is in progress — try again shortly."
      await saveTaxCategory(() => Response.json({ error: sentence }, { status: 503 }))
      expect(await screen.findByText(sentence)).toBeInTheDocument()
    })
  })

  describe("a refused load", () => {
    itWordsABareForbiddenLoad({ submit: loadTaxCategories, viewForbidden: TAX_CATEGORIES_VIEW_FORBIDDEN })
    itKeepsAWordedForbiddenLoad({ submit: loadTaxCategories })

    it("names Finance view, which the route needs", () => {
      expect(TAX_CATEGORIES_VIEW_FORBIDDEN).toContain("Finance view")
    })

    it("shows the card's own message for a 500 that carries a sentence", async () => {
      await loadTaxCategories(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }))
      expect(await screen.findByText("Could not load the tax categories.")).toBeInTheDocument()
      expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument()
    })
  })
})

describe("the GST overrides card", () => {
  describe("a refused resume", () => {
    const failure = { submit: resumeOverrides, fallback: "Could not resume the GST figures." }
    itWordsA403Save({ submit: resumeOverrides })
    itShowsEveryRefusal(failure)

    it("shows the card's own message for a 500 that carries a sentence", async () => {
      await resumeOverrides(() => Response.json({ error: "connect ECONNREFUSED 10.0.0.4" }, { status: 500 }))
      expect(await screen.findByText(failure.fallback)).toBeInTheDocument()
      expect(screen.queryByText(/ECONNREFUSED/)).not.toBeInTheDocument()
    })
  })

  describe("a refused load", () => {
    itWordsABareForbiddenLoad({ submit: loadOverrides, viewForbidden: TAX_OVERRIDES_VIEW_FORBIDDEN })
    itKeepsAWordedForbiddenLoad({ submit: loadOverrides })

    it("names Finance view, which the route needs", () => {
      expect(TAX_OVERRIDES_VIEW_FORBIDDEN).toContain("Finance view")
    })
  })
})
