// @vitest-environment jsdom

import "@testing-library/jest-dom/vitest"
import { beforeEach, describe, expect, it, vi } from "vitest"

import { fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-time-render"

/** The GST number card (#5291): finance edit changes it, finance view reads it, and a failed load is never saved over. */
const session = vi.hoisted(() => ({ value: {} as object }))
vi.mock("next-auth/react", () => ({ useSession: () => session.value }))

import { GstNumberCard } from "../gst-number-card"

const fetchMock = vi.fn()
const answer = (status: number, body: object) => ({ ok: status < 300, status, json: async () => body })
const signInAs = (role: string) => {
  session.value = { status: "authenticated", data: { user: { id: "officer-1", accessRoles: [role], canLogin: true } } }
}
const putBodies = () =>
  fetchMock.mock.calls.filter(([, init]) => init?.method === "PUT").map(([, init]) => JSON.parse(init.body as string))

function serve(gstNumber: string | null, put: { status: number; body: object } = { status: 200, body: { gstNumber } }) {
  fetchMock.mockImplementation(async (_url: string, init?: RequestInit) =>
    init?.method === "PUT" ? answer(put.status, put.body) : answer(200, { gstNumber }))
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal("fetch", fetchMock)
  signInAs("FINANCE_ADMIN")
})

describe("the GST number card", () => {
  it("says Not set, and a treasurer who is not a Full Admin sets it", async () => {
    serve(null, { status: 200, body: { gstNumber: "12-345-678" } })
    render(<GstNumberCard />)
    expect(await screen.findByText("Not set")).toBeInTheDocument()
    fireEvent.click(screen.getByRole("button", { name: "Edit" }))
    const save = screen.getByRole("button", { name: "Save" })
    expect(save).toBeDisabled()
    fireEvent.change(screen.getByLabelText("Club GST number"), { target: { value: "12-345-678" } })
    fireEvent.click(save)
    expect(await screen.findByText("GST number saved.")).toBeInTheDocument()
    expect(screen.getByText("12-345-678")).toBeInTheDocument()
    expect(putBodies()).toEqual([{ gstNumber: "12-345-678" }])
  })

  it("clears a number, and will not save one the rule refuses or one that is unchanged", async () => {
    serve("12-345-678", { status: 200, body: { gstNumber: null } })
    render(<GstNumberCard />)
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }))
    const input = screen.getByLabelText("Club GST number")
    const save = screen.getByRole("button", { name: "Save" })
    fireEvent.change(input, { target: { value: "pending" } })
    expect(save).toBeDisabled()
    expect(input).toHaveAttribute("aria-invalid", "true")
    expect(input).toHaveAccessibleDescription(/at least one digit/)
    fireEvent.change(input, { target: { value: " 12-345-678 " } })
    expect(save).toBeDisabled()
    fireEvent.change(input, { target: { value: "" } })
    fireEvent.click(save)
    expect(await screen.findByText("GST number cleared.")).toBeInTheDocument()
    expect(screen.getByText("Not set")).toBeInTheDocument()
  })

  it("shows a finance viewer the number and why they cannot change it", async () => {
    signInAs("ADMIN_READONLY")
    serve("12-345-678")
    render(<GstNumberCard />)
    expect(await screen.findByText("12-345-678")).toBeInTheDocument()
    expect(screen.getByTestId("admin-view-only-banner")).toHaveTextContent(/needs finance edit access/)
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
  })

  it("keeps Edit unavailable when the number did not load", async () => {
    fetchMock.mockResolvedValue(answer(500, { error: "nope" }))
    render(<GstNumberCard />)
    await waitFor(() => expect(screen.getByText(/Could not load the club's GST number/)).toBeInTheDocument())
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled()
  })
})
