// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { XeroOperation } from "../types"
import { useResolveOperation } from "../use-resolve-operation"

/**
 * ALP-1198 (`INV-INT-058`): "Resolve by hand" on a failed invoice. A
 * booking's own is asked for by number alone where Xero may have it; otherwise
 * the booking may need none (ALP-1295), and a change's extra invoice may have
 * been billed another way. A row the route refuses says
 * why before anything is typed.
 */
const NUMBER = "Xero invoice number"
const IN_XERO = "It is in Xero"
const OTHER_WAY = "The change was billed another way"
const record = () => screen.getByRole("button", { name: "Record the answer" })
const failAction = vi.fn()

/** The panel's own resolve, over the row as the page loaded it. */
function PanelHarness({ operation }: { operation: Partial<XeroOperation> }) {
  const { resolveOperation, resolveDialogs } = useResolveOperation({
    prompt: async () => null, failAction, clearActionError: () => {}, onMessage: () => {},
    setResolvingOperationId: () => {}, fetchOperations: async () => {}, onRefreshDiagnostics: () => {},
  })
  return (
    <div>
      <button type="button" onClick={() => void resolveOperation(operation as XeroOperation)}>open</button>
      {resolveDialogs}
    </div>
  )
}

const row = (over: Partial<XeroOperation>): Partial<XeroOperation> => ({
  id: "op-1", status: "FAILED", resolveRefusal: null, resolveAsksCreditNoteNumber: false,
  resolveReversalInvoiceAmountCents: null, resolveInvoiceAsk: null, resolveInvoiceAmountCents: null, ...over,
})

function answering(body: unknown, status: number) {
  const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }))
  vi.stubGlobal("fetch", fetchMock)
  return { fetchMock, sent: () => JSON.parse(String(fetchMock.mock.calls[0]![1]?.body)) as unknown }
}

function press(operation: Partial<XeroOperation>) {
  render(<PanelHarness operation={operation} />)
  fireEvent.click(screen.getByText("open"))
}

afterEach(() => {
  vi.unstubAllGlobals()
  failAction.mockReset()
})

describe("a failed invoice's resolve dialog (ALP-1198, ALP-1295)", () => {
  it("offers both amounts after a failed Retry of an unanswered send", async () => {
    press(row({ resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: 20_000, requestPayload: { createSending: { earlierSendUnanswered: true } } }))
    expect((await screen.findByRole("dialog")).textContent).toContain("$200.00 or what the booking is worth now")
  })

  it("MUTATION: asks for a booking invoice's number alone, says the amount it must be for, and sends the number", async () => {
    const { fetchMock, sent } = answering({ ok: true, message: "Recorded" }, 200)
    press(row({ resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: 20_000 }))
    const dialog = await screen.findByRole("dialog", { name: "Which invoice is this booking's?" })
    expect(dialog.textContent).toContain("It must be for exactly $200.00")
    expect(dialog.textContent).toContain("press Retry in background")
    for (const label of [IN_XERO, OTHER_WAY]) expect(screen.queryByLabelText(label)).toBeNull()
    expect(record()).toHaveProperty("disabled", true)
    fireEvent.change(screen.getByLabelText(NUMBER), { target: { value: "INV-0123" } })
    fireEvent.click(record())
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    expect(String(fetchMock.mock.calls[0]![0])).toBe("/api/admin/xero/operations/op-1/resolve")
    expect(sent()).toEqual({ invoiceNumber: "INV-0123", reason: "Checked in Xero" })
  })

  it("MUTATION: a booking invoice Xero cannot have takes its number, or that none is needed, and says what that costs", async () => {
    const { sent, fetchMock } = answering({ ok: true, message: "Recorded" }, 200)
    press(row({ resolveInvoiceAsk: "booking-or-none", resolveInvoiceAmountCents: null }))
    const dialog = await screen.findByRole("dialog", { name: "Which invoice is this booking's?" })
    expect(dialog.textContent).toContain("exactly what the booking is worth now")
    expect(dialog.textContent).toContain("that hold still runs out")
    expect(record()).toHaveProperty("disabled", true)
    fireEvent.click(screen.getByLabelText("No invoice is needed, or it was billed another way"))
    fireEvent.click(record())
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sent()).toEqual({ billedAnotherWay: true, reason: "Checked in Xero" })
  })

  it("MUTATION: picks neither answer for an extra invoice, and sends that it was billed another way without a number typed before", async () => {
    const { sent, fetchMock } = answering({ ok: true, message: "Recorded" }, 200)
    press(row({ resolveInvoiceAsk: "extra", resolveInvoiceAmountCents: 6_000 }))
    await screen.findByRole("dialog", { name: "Where was this change billed?" })
    expect(screen.getByLabelText(IN_XERO)).toHaveProperty("checked", false)
    expect(screen.getByLabelText(OTHER_WAY)).toHaveProperty("checked", false)
    expect(record()).toHaveProperty("disabled", true)
    fireEvent.click(screen.getByLabelText(IN_XERO))
    fireEvent.change(screen.getByLabelText(NUMBER), { target: { value: "INV-0123" } })
    fireEvent.click(screen.getByLabelText(OTHER_WAY))
    fireEvent.click(record())
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sent()).toEqual({ billedAnotherWay: true, reason: "Checked in Xero" })
  })

  it("MUTATION: sends the extra invoice's number once the officer says it is in Xero, and names each field apart", async () => {
    const { sent, fetchMock } = answering({ ok: true, message: "Recorded" }, 200)
    press(row({ resolveInvoiceAsk: "extra", resolveInvoiceAmountCents: 6_000 }))
    fireEvent.click(await screen.findByLabelText(IN_XERO))
    // The answer and the number field once shared an id, so what was typed went to the answer.
    const ids = [...document.querySelectorAll("[role=dialog] [id]")].map((element) => element.id)
    expect(new Set(ids).size).toBe(ids.length)
    fireEvent.change(screen.getByLabelText(NUMBER), { target: { value: "INV-0123" } })
    fireEvent.click(record())
    await waitFor(() => expect(fetchMock).toHaveBeenCalled())
    expect(sent()).toEqual({ invoiceNumber: "INV-0123", reason: "Checked in Xero" })
  })

  it("keeps the dialog open with the route's refusal and what was typed", async () => {
    answering({ error: "Xero has no invoice numbered INV-0999." }, 409)
    press(row({ resolveInvoiceAsk: "booking", resolveInvoiceAmountCents: 20_000 }))
    fireEvent.change(await screen.findByLabelText(NUMBER), { target: { value: "INV-0999" } })
    fireEvent.click(record())
    const refusal = await screen.findByText("Xero has no invoice numbered INV-0999.")
    const field = screen.getByLabelText(NUMBER)
    expect(field).toHaveProperty("value", "INV-0999")
    expect(field.getAttribute("aria-describedby")!.split(" ")).toContain(refusal.id)
    expect(failAction).not.toHaveBeenCalled()
  })

  it("MUTATION: says why an entrance fee or subscription invoice cannot be resolved, and asks nothing", async () => {
    press(row({ resolveRefusal: "Press Retry in background: the app looks for it first." }))
    await waitFor(() => expect(failAction).toHaveBeenCalledWith("Press Retry in background: the app looks for it first."))
    expect(screen.queryByRole("dialog")).toBeNull()
  })
})
