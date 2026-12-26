// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { XeroOperation } from "../types"
import { useResolveOperation } from "../use-resolve-operation"
import { useResolveWithReversalDialog, type ResolveWithReversalAnswer, type ResolveWithReversalRequest } from "../resolve-with-reversal-dialog"

/**
 * ALP-1102: "Resolve by hand" on a failed card refund's reversal asks whether
 * its invoice was made in Xero. Neither answer is picked for the officer, the
 * number is asked only when they say it was made, and a refusal keeps the
 * dialog open with what was typed.
 */
function Harness({ submit, asks = "whether-made" }: { submit: (answer: ResolveWithReversalAnswer) => Promise<string | null>; asks?: ResolveWithReversalRequest["asks"] }) {
  const { openResolveWithReversal, resolveWithReversalDialog } = useResolveWithReversalDialog()
  return (
    <div>
      <button type="button" onClick={() => openResolveWithReversal({ amountLabel: "$30.00", asks, submit })}>open</button>
      {resolveWithReversalDialog}
    </div>
  )
}

const MADE = "I made the invoice in Xero"
const NONE = "No invoice was made"
const NUMBER = "Xero invoice number"
const record = () => screen.getByRole("button", { name: "Record the answer" })

async function open(props: Parameters<typeof Harness>[0]) {
  render(<Harness {...props} />)
  fireEvent.click(screen.getByText("open"))
  await screen.findByRole("dialog")
}

/** The panel's own resolve, over the row as the page loaded it. */
function PanelHarness({ operation }: { operation: Partial<XeroOperation> }) {
  const { resolveOperation, recordReplacement, resolveDialogs } = useResolveOperation({
    prompt: async () => null, failAction: () => {}, clearActionError: () => {}, onMessage: () => {},
    setResolvingOperationId: () => {}, fetchOperations: async () => {}, onRefreshDiagnostics: () => {},
  })
  return (
    <div>
      <button type="button" onClick={() => void resolveOperation(operation as XeroOperation)}>open</button>
      <button type="button" onClick={() => recordReplacement(operation as XeroOperation)}>replace</button>
      {resolveDialogs}
    </div>
  )
}

afterEach(() => vi.unstubAllGlobals())

describe("the reversal invoice's resolve dialog (ALP-1102)", () => {
  it("MUTATION: picks neither answer, and records nothing until one is given", async () => {
    await open({ submit: vi.fn(async () => null) })
    expect(screen.getByLabelText(MADE)).toHaveProperty("checked", false)
    expect(screen.getByLabelText(NONE)).toHaveProperty("checked", false)
    expect(screen.queryByLabelText(NUMBER)).toBeNull()
    expect(record()).toHaveProperty("disabled", true)
    expect(screen.getByText(/It must be for exactly \$30\.00 and approved/)).toBeDefined()
  })

  it("asks for the number once it was made, and sends it as typed with the reason", async () => {
    const submit = vi.fn(async () => null)
    await open({ submit })
    fireEvent.click(screen.getByLabelText(MADE))
    expect(record()).toHaveProperty("disabled", true)
    fireEvent.change(screen.getByLabelText(NUMBER), { target: { value: "INV-0123" } })
    fireEvent.click(record())
    await waitFor(() => expect(submit).toHaveBeenCalledWith({ reversalInvoiceNumber: "INV-0123", reason: "Checked in Xero" }))
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  })

  it("sends that none was made, and no number typed before the officer changed their mind", async () => {
    const submit = vi.fn(async () => null)
    await open({ submit })
    fireEvent.click(screen.getByLabelText(MADE))
    fireEvent.change(screen.getByLabelText(NUMBER), { target: { value: "INV-0123" } })
    fireEvent.click(screen.getByLabelText(NONE))
    fireEvent.click(record())
    await waitFor(() => expect(submit).toHaveBeenCalledWith({ noReversalInvoiceMade: true, reason: "Checked in Xero" }))
  })

  it("MUTATION: tells the route when the row the officer read was last changed", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ ok: true, message: "Recorded" }), { status: 200 }))
    vi.stubGlobal("fetch", fetchMock)
    render(<PanelHarness operation={{ id: "op-1", updatedAt: "2026-06-30T01:02:03.004Z", resolveReversalInvoiceAmountCents: 3_000, reversalSaidNoneMade: false }} />)
    fireEvent.click(screen.getByText("open"))
    fireEvent.click(await screen.findByLabelText(NONE))
    fireEvent.click(record())
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ noReversalInvoiceMade: true, reason: "Checked in Xero", operationUpdatedAt: "2026-06-30T01:02:03.004Z" })
  })

  it("asks only for the number where an officer already said none was made", async () => {
    await open({ submit: vi.fn(async () => null), asks: "found-since" })
    expect(screen.getByLabelText(MADE)).toHaveProperty("checked", true)
    expect(screen.queryByLabelText(NONE)).toBeNull()
    expect(screen.getByLabelText(NUMBER)).toBeDefined()
  })

  it("MUTATION: the replacement of a voided one asks for its number alone, on a finished row too, and says when the row was last changed (ALP-1160)", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify({ error: "Invoice INV-0124 is voided in Xero." }), { status: 409 }))
    vi.stubGlobal("fetch", fetchMock)
    render(<PanelHarness operation={{ id: "op-1", status: "SUCCEEDED", updatedAt: "2026-06-30T01:02:03.004Z", resolveReversalInvoiceAmountCents: null, replaceReversalInvoiceAmountCents: 3_000 }} />)
    fireEvent.click(screen.getByText("replace"))
    const dialog = await screen.findByRole("dialog", { name: "Record the replacement invoice" })
    expect(dialog.textContent).toContain("The invoice that put $30.00 back for a failed card refund was voided or deleted in Xero.")
    expect(dialog.textContent).toContain("It must be for exactly $30.00 and approved")
    for (const label of [MADE, NONE]) expect(screen.queryByLabelText(label)).toBeNull()
    const submit = screen.getByRole("button", { name: "Record the invoice" })
    expect(submit).toHaveProperty("disabled", true)
    fireEvent.change(screen.getByLabelText(NUMBER), { target: { value: "INV-0124" } })
    fireEvent.click(submit)
    const alert = await screen.findByText("Invoice INV-0124 is voided in Xero.")
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toEqual({ reversalInvoiceNumber: "INV-0124", reason: "Checked in Xero", operationUpdatedAt: "2026-06-30T01:02:03.004Z" })
    const describedBy = screen.getByLabelText(NUMBER).getAttribute("aria-describedby")!.split(" ")
    expect(describedBy).toHaveLength(2)
    expect(describedBy).toContain(alert.id)
  })

  it("stays open while Xero is checked, then shows the refusal with what was typed; Enter submits", async () => {
    let answer!: (refusal: string | null) => void
    const submit = vi.fn(() => new Promise<string | null>((resolve) => (answer = resolve)))
    await open({ submit })
    fireEvent.click(screen.getByLabelText(MADE))
    fireEvent.change(screen.getByLabelText(NUMBER), { target: { value: "INV-0999" } })
    fireEvent.keyDown(screen.getByLabelText(NUMBER), { key: "Enter" })
    expect(await screen.findByRole("button", { name: "Checking…" })).toHaveProperty("disabled", true)
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }))
    expect(screen.getByRole("dialog")).toBeDefined()

    await act(async () => answer("Xero has no invoice numbered INV-0999."))
    const alert = await screen.findByRole("alert")
    expect(alert.textContent).toBe("Xero has no invoice numbered INV-0999.")
    const field = screen.getByLabelText(NUMBER)
    expect(field).toHaveProperty("value", "INV-0999")
    expect(field.getAttribute("aria-describedby")).toBe(alert.id)
    expect(field.getAttribute("aria-invalid")).toBe("true")
    expect(submit).toHaveBeenCalledTimes(1)
  })
})
