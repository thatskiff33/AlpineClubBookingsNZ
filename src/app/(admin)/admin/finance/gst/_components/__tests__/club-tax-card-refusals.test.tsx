// @vitest-environment jsdom

/**
 * A refused GST history write reads the one way every admin screen does
 * (#5347). Changing the history needs Full Admin, so a worded 403 keeps its own
 * sentence, a bare 403 shows the Full-Admin sentence (never the raw word
 * "Forbidden"), a 4xx shows the route's sentence and a 5xx, or a request that
 * never gets an answer, the card's own message. Wording only: the request is
 * the one the card always made.
 */

import "@testing-library/jest-dom/vitest"
import { Children, isValidElement, type ReactNode } from "react"
import { afterEach, describe, vi } from "vitest"

import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render"
import { itShowsEveryRefusal, itWordsAFullAdminWrite } from "@/lib/__tests__/support/failed-write-cases"

vi.mock("next-auth/react", () => ({
  useSession: () => ({
    status: "authenticated",
    data: { user: { id: "member-1", accessRoles: ["ADMIN"], canLogin: true } },
  }),
}))

// Render the design-system Select as a native <select> carrying its trigger's id, so its <Label> names it.
vi.mock("@/components/ui/select", () => {
  const SelectTrigger: (props: { id?: string; children?: ReactNode }) => null = () => null
  return {
    Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (value: string) => void; children?: ReactNode }) => {
      const trigger = Children.toArray(children).find((child) => isValidElement(child) && child.type === SelectTrigger)
      const id = isValidElement<{ id?: string }>(trigger) ? trigger.props.id : undefined
      return (
        <select id={id} value={value} onChange={(event) => onValueChange?.(event.target.value)}>
          <option value="" />
          {children}
        </select>
      )
    },
    SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
    SelectTrigger,
    SelectValue: () => null,
    SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => <option value={value}>{children}</option>,
  }
})

import { ClubTaxCard } from "../club-tax-card"

const STATE = {
  periods: [
    {
      gstRegistered: true,
      taxRateBasisPoints: 1500,
      xeroTaxType: "OUTPUT2",
      effectiveFrom: "2010-10-01",
      returnFrequency: null,
      accountingBasis: null,
      status: "current",
      recorded: false,
    },
  ],
  earliestChangeDate: "2026-07-02",
  xeroIntegration: true,
  xeroRevenueRates: [
    { taxType: "OUTPUT2", name: "15% GST on Income", rateBasisPoints: 1500, active: true, revenue: true, expenses: false },
  ],
}

async function save(answer: () => Response | Promise<Response>) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init?: RequestInit) =>
      init?.method ? answer() : Response.json({ state: STATE, keepingOldTreatment: null }),
    ),
  )
  render(<ClubTaxCard />)
  fireEvent.click(await screen.findByRole("button", { name: "Add a period" }))
  fireEvent.click(screen.getByLabelText("The club is GST-registered"))
  fireEvent.change(screen.getByLabelText("Starts on"), { target: { value: "2020-04-01" } })
  fireEvent.click(screen.getByLabelText(/I understand/))
  fireEvent.click(screen.getByRole("button", { name: "Save period" }))
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const failure = { submit: save, fallback: "Could not save the club's GST history." }

describe("GST history card: a refused save", () => {
  itWordsAFullAdminWrite(failure)
  itShowsEveryRefusal(failure)
})
