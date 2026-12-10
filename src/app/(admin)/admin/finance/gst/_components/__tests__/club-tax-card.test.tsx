// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest"
import { Children, isValidElement, type ReactNode } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { fireEvent, render, screen, waitFor, within } from "@/lib/__tests__/support/club-time-render"

/*
  The GST history card (#4632, ALP-757): add and edit with the dirty gate and
  confirmation tick, the GST return record a registered period needs, the Xero
  code asked for only with Xero on, the server's refusal shown as it words it,
  and the view-only contract for a finance viewer who is not a Full Admin. The
  route's own test proves the server refuses the write regardless; this proves
  what the screen offers.
*/

const session = vi.hoisted(() => ({
  value: {
    status: "authenticated" as "authenticated" | "loading",
    data: null as null | { user: { id: string; accessRoles: string[]; canLogin: boolean } },
  },
}))
vi.mock("next-auth/react", () => ({ useSession: () => session.value }))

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
import { ADMIN_VIEW_ONLY_SECTION_HEADING } from "@/components/admin/view-only-action"

const BASELINE = {
  gstRegistered: true,
  taxRateBasisPoints: 1500,
  xeroTaxType: "OUTPUT2",
  effectiveFrom: "2010-10-01",
  returnFrequency: null,
  accountingBasis: null,
  status: "current",
  recorded: false,
}

const STATE = {
  periods: [BASELINE],
  earliestChangeDate: "2026-07-02",
  xeroIntegration: true,
  xeroRevenueRates: [
    { taxType: "OUTPUT2", name: "15% GST on Income", rateBasisPoints: 1500, active: true, revenue: true, expenses: false },
    { taxType: "TAX009", name: "17% GST on Income", rateBasisPoints: 1700, active: true, revenue: true, expenses: false },
  ],
}

const fetchMock = vi.fn()

function serve(state: object, write?: { status: number; body: object }) {
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    if (write && init?.method) return { ok: write.status < 300, status: write.status, json: async () => write.body }
    return { ok: true, status: 200, json: async () => ({ state, keepingOldTreatment: url.includes("?from=") ? 3 : null }) }
  })
}

function signInAs(accessRoles: string[]) {
  session.value = { status: "authenticated", data: { user: { id: "member-1", accessRoles, canLogin: true } } }
}

function writeCalls(method: string) {
  return fetchMock.mock.calls.filter(([, init]) => (init as RequestInit | undefined)?.method === method)
}

function sentBody(method: string) {
  return JSON.parse(writeCalls(method)[0]![1].body as string) as Record<string, unknown>
}

beforeEach(() => {
  fetchMock.mockReset()
  serve(STATE)
  vi.stubGlobal("fetch", fetchMock)
  signInAs(["ADMIN"])
})

const saveButton = () => screen.getByRole("button", { name: "Save period" })
const choose = (label: RegExp | string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } })

async function openAdd() {
  render(<ClubTaxCard />)
  fireEvent.click(await screen.findByRole("button", { name: "Add a period" }))
}

describe("a Full Admin", () => {
  it("sees each period with its dates, treatment, return record and whether the club recorded it, and no banner", async () => {
    render(<ClubTaxCard />)
    const row = await screen.findByTestId("club-tax-period-current")
    expect(row).toHaveTextContent(/2010-10-01.*15%.*OUTPUT2/)
    expect(row).toHaveTextContent(/Not recorded/)
    expect(row).toHaveTextContent(/not recorded by the club/)
    expect(screen.getByTestId("admin-view-only-banner")).toBeEmptyDOMElement()
    // The first period can be edited but never deleted.
    expect(within(row).getByRole("button", { name: "Edit the period from 2010-10-01" })).toBeEnabled()
    expect(within(row).queryByRole("button", { name: /Delete/ })).not.toBeInTheDocument()
  })

  it("cannot save an untouched new period (the dirty gate), even with the tick", async () => {
    serve({ ...STATE, periods: [{ ...BASELINE, returnFrequency: "TWO_MONTHLY", accountingBasis: "PAYMENTS", recorded: true }] })
    await openAdd()
    fireEvent.click(screen.getByLabelText(/I understand/))
    expect(saveButton()).toBeDisabled()
    expect(screen.getByText(/already the club.s GST treatment and return record on that date/)).toBeInTheDocument()
  })

  it("refills an untouched new period from the period its new date follows, and keeps values typed in", async () => {
    const recorded = { ...BASELINE, returnFrequency: "TWO_MONTHLY", accountingBasis: "PAYMENTS", recorded: true, status: "past" }
    const later = { ...recorded, taxRateBasisPoints: 1700, xeroTaxType: "TAX009", effectiveFrom: "2025-04-01", status: "current" }
    serve({ ...STATE, periods: [recorded, later] })
    await openAdd()
    expect(screen.getByLabelText("GST rate, in basis points")).toHaveValue("1700")
    choose("Starts on", "2023-01-01")
    expect(screen.getByLabelText("GST rate, in basis points")).toHaveValue("1500")
    expect(screen.getByLabelText("Xero tax code")).toHaveValue("OUTPUT2")
    choose("GST return frequency", "MONTHLY")
    choose("Starts on", "2026-08-01")
    expect(screen.getByLabelText("GST rate, in basis points")).toHaveValue("1500")
    expect(screen.getByLabelText("GST return frequency")).toHaveValue("MONTHLY")
  })

  it("needs the return record on a registered period, and the tick, before it can be saved", async () => {
    await openAdd()
    fireEvent.click(screen.getByLabelText(/I understand/))
    expect(saveButton()).toBeDisabled()
    choose("GST return frequency", "SIX_MONTHLY")
    expect(saveButton()).toBeDisabled()
    choose("GST accounting basis", "INVOICE")
    expect(saveButton()).toBeEnabled()
  })

  it("shows how many bookings keep the old treatment, and sends a confirmed unregistered period", async () => {
    await openAdd()
    expect(await screen.findByTestId("club-tax-keeping-count")).toHaveTextContent(/3 bookings already made/)
    expect(fetchMock).toHaveBeenCalledWith("/api/admin/club-tax?from=2026-07-02")
    fireEvent.click(screen.getByLabelText("The club is GST-registered"))
    expect(screen.queryByLabelText("GST return frequency")).not.toBeInTheDocument()
    fireEvent.click(screen.getByLabelText(/I understand/))
    fireEvent.click(saveButton())
    await waitFor(() => expect(writeCalls("PUT")).toHaveLength(1))
    expect(sentBody("PUT")).toEqual({
      gstRegistered: false,
      taxRateBasisPoints: 0,
      xeroTaxType: null,
      effectiveFrom: "2026-07-02",
      returnFrequency: null,
      accountingBasis: null,
      replacing: null,
      confirmed: true,
    })
  })

  it("edits the first period's return record in place, naming the period it replaces", async () => {
    render(<ClubTaxCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit the period from 2010-10-01" }))
    expect(screen.getByLabelText("Starts on")).toHaveValue("2010-10-01")
    // Nothing changed yet.
    fireEvent.click(screen.getByLabelText(/I understand/))
    expect(saveButton()).toBeDisabled()
    choose("GST return frequency", "TWO_MONTHLY")
    choose("GST accounting basis", "PAYMENTS")
    fireEvent.click(saveButton())
    await waitFor(() => expect(writeCalls("PUT")).toHaveLength(1))
    expect(sentBody("PUT")).toMatchObject({
      effectiveFrom: "2010-10-01",
      replacing: "2010-10-01",
      xeroTaxType: "OUTPUT2",
      returnFrequency: "TWO_MONTHLY",
      accountingBasis: "PAYMENTS",
    })
  })

  it("shows the server's refusal as it words it, and keeps the form open", async () => {
    serve(STATE, { status: 409, body: { error: "That would change the tax from 2020-04-01 to 2026-04-01, but 4 bookings were made in that time." } })
    await openAdd()
    fireEvent.click(screen.getByLabelText("The club is GST-registered"))
    fireEvent.change(screen.getByLabelText("Starts on"), { target: { value: "2020-04-01" } })
    fireEvent.click(screen.getByLabelText(/I understand/))
    fireEvent.click(saveButton())
    await waitFor(() => expect(screen.getByTestId("club-tax-error")).toHaveTextContent(/4 bookings were made/))
    expect(saveButton()).toBeInTheDocument()
  })

  it("offers only Xero codes at the chosen rate when Xero is on", async () => {
    await openAdd()
    fireEvent.change(screen.getByLabelText(/GST rate/), { target: { value: "1700" } })
    const codes = Array.from((screen.getByLabelText("Xero tax code") as HTMLSelectElement).options).map((o) => o.value)
    expect(codes).toEqual(["", "TAX009"])
    expect(saveButton()).toBeDisabled()
  })

  it("asks for no Xero code, and shows none, when Xero is off", async () => {
    serve({ ...STATE, xeroIntegration: false, xeroRevenueRates: null })
    await openAdd()
    expect(screen.getByTestId("club-tax-period-current")).not.toHaveTextContent(/OUTPUT2/)
    expect(screen.queryByLabelText("Xero tax code")).not.toBeInTheDocument()
    fireEvent.change(screen.getByLabelText(/GST rate/), { target: { value: "1700" } })
    choose("GST return frequency", "MONTHLY")
    choose("GST accounting basis", "HYBRID")
    fireEvent.click(screen.getByLabelText(/I understand/))
    expect(saveButton()).toBeEnabled()
    fireEvent.click(saveButton())
    await waitFor(() => expect(writeCalls("PUT")).toHaveLength(1))
    expect(sentBody("PUT")).toMatchObject({ taxRateBasisPoints: 1700, xeroTaxType: null })
  })

  it("keeps its feedback region mounted before any error, and announces a refused delete with the editor closed", async () => {
    const past = { ...BASELINE, gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null, effectiveFrom: "2020-04-01", status: "past", recorded: true }
    serve({ ...STATE, periods: [BASELINE, past] }, { status: 409, body: { error: "That would change the tax from 2020-04-01, but 2 subscription charges were made in that time." } })
    render(<ClubTaxCard />)
    await screen.findByTestId("club-tax-period-past")
    const region = screen.getByTestId("club-tax-error")
    expect(region).toHaveAttribute("role", "alert")
    expect(region).toBeEmptyDOMElement()
    fireEvent.click(screen.getByRole("button", { name: "Delete the period from 2020-04-01" }))
    fireEvent.click(await screen.findByRole("button", { name: "Delete the period" }))
    await waitFor(() => expect(writeCalls("DELETE")).toHaveLength(1))
    await waitFor(() => expect(screen.getByTestId("club-tax-error")).toHaveTextContent(/2 subscription charges/))
    // The same node carried the message: it was mounted before the refusal arrived.
    expect(screen.getByTestId("club-tax-error")).toBe(region)
    expect(screen.queryByRole("button", { name: "Save period" })).not.toBeInTheDocument()
  })

  it("offers Delete on every period but the first", async () => {
    serve({
      ...STATE,
      periods: [
        BASELINE,
        { ...BASELINE, gstRegistered: false, taxRateBasisPoints: 0, xeroTaxType: null, effectiveFrom: "2020-04-01", status: "past", recorded: true },
        { ...BASELINE, effectiveFrom: "2026-08-01", status: "scheduled", recorded: true },
      ],
    })
    render(<ClubTaxCard />)
    await screen.findByTestId("club-tax-period-scheduled")
    expect(screen.getAllByRole("button", { name: /^Delete the period from/ }).map((button) => button.getAttribute("aria-label")))
      .toEqual(["Delete the period from 2020-04-01", "Delete the period from 2026-08-01"])
  })
})

describe("a finance viewer who is not a Full Admin", () => {
  beforeEach(() => signInAs(["FINANCE_USER"]))

  it("sees the schedule and is told once, in the banner, that changing it needs Full Admin", async () => {
    render(<ClubTaxCard />)
    await screen.findByTestId("club-tax-period-current")
    const banner = screen.getByTestId("admin-view-only-banner")
    expect(banner).toHaveTextContent(ADMIN_VIEW_ONLY_SECTION_HEADING)
    expect(banner).toHaveTextContent(/needs\s+Full Admin/)
    expect(screen.getAllByTestId("admin-view-only-banner")).toHaveLength(1)
  })

  it("is offered no enabled way to change it", async () => {
    render(<ClubTaxCard />)
    const add = await screen.findByRole("button", { name: "Add a period" })
    expect(add).toBeDisabled()
    expect(screen.getByRole("button", { name: "Edit the period from 2010-10-01" })).toBeDisabled()
    fireEvent.click(add)
    expect(screen.queryByRole("button", { name: "Save period" })).not.toBeInTheDocument()
    expect(writeCalls("PUT")).toHaveLength(0)
  })

  it("keeps the banner mounted from first paint", () => {
    fetchMock.mockImplementation(() => new Promise(() => {}))
    render(<ClubTaxCard />)
    expect(screen.getByText(/Loading the club.s GST history/)).toBeInTheDocument()
    expect(screen.getByTestId("admin-view-only-banner")).toBeInTheDocument()
  })
})
