// @vitest-environment jsdom

// #5347: a refused member create or update words itself the one way every
// admin screen does. A worded 403 keeps its own sentence, a bare 403 shows the
// shared reason (never the raw word "Forbidden"), a 4xx shows the server's
// sentence, and a 5xx or an unreadable reply shows "Save failed". A 400 or 422
// that names its fields still shows one line per field.

import "@testing-library/jest-dom/vitest"
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases"
import { MemberEditorDialog } from "../member-editor-dialog"

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}))
vi.mock("@/hooks/use-access-role-options", async () => {
  const { buildFallbackAccessRoleOptions } = await import("@/lib/access-role-definitions")
  const options = buildFallbackAccessRoleOptions()
  return { useAccessRoleOptions: () => options }
})
vi.mock("@/components/member-address-fields", () => ({
  MemberAddressFields: () => <div data-testid="member-address-fields" />,
}))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function submit(answer: () => Response | Promise<Response>) {
  vi.stubGlobal("fetch", vi.fn(async () => answer()))
  render(
    <MemberEditorDialog
      open
      xeroConnected={false}
      xeroOrgShortCode={null}
      onOpenChange={vi.fn()}
      onSaved={vi.fn()}
      onSuccess={vi.fn()}
      onWarning={vi.fn()}
    />,
  )
  fireEvent.click(screen.getByRole("button", { name: "Create Member" }))
}

describe("member editor dialog", () => {
  itWordsA403Save({ submit })
  itShowsEveryRefusal({ submit, fallback: "Save failed" })

  it("still shows one line per refused field for a 422", async () => {
    await submit(() =>
      Response.json(
        { error: "Validation failed", details: { email: ["Invalid email address"] } },
        { status: 422 },
      ),
    )

    expect(await screen.findByText(/Email: Invalid email address/)).toBeInTheDocument()
  })

  it("keeps the dialog's own sentence when a Xero choice is still to be made", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({})))
    render(
      <MemberEditorDialog
        open
        xeroConnected
        xeroOrgShortCode={null}
        onOpenChange={vi.fn()}
        onSaved={vi.fn()}
        onSuccess={vi.fn()}
        onWarning={vi.fn()}
      />,
    )
    fireEvent.click(screen.getByRole("button", { name: "Create Member" }))

    expect(
      await screen.findByText("Choose whether to link an existing Xero contact or create a new one."),
    ).toBeInTheDocument()
  })
})
