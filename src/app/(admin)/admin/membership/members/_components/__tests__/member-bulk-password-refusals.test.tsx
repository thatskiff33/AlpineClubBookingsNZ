// @vitest-environment jsdom

// #5347: the bulk change dialogs and the password email dialog word a refused
// write the one way every admin screen does. A worded 403 keeps its own
// sentence, a bare 403 shows the shared reason (never the raw word
// "Forbidden"), a 4xx shows the server's sentence, and a 5xx or an
// unreadable reply shows the dialog's own message.

import "@testing-library/jest-dom/vitest"
import { useState, type ReactNode } from "react"
import { cleanup, fireEvent, render, screen, waitFor } from "@/lib/__tests__/support/club-season-render"
import { afterEach, describe, vi } from "vitest"
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases"
import { MemberBulkDialog } from "../member-bulk-dialog"
import { MemberBulkMembershipDialog } from "../member-bulk-membership-dialog"
import { MemberBulkSubscriptionCategoryDialog } from "../member-bulk-subscription-category-dialog"
import { MemberPasswordActionDialog } from "../member-password-action-dialog"

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}))
vi.mock("@/hooks/use-access-role-options", () => ({ useAccessRoleOptions: () => [] }))
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value: string
    onValueChange: (value: string) => void
    children: ReactNode
  }) => (
    <select value={value} onChange={(event) => onValueChange(event.target.value)}>
      {children}
    </select>
  ),
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
}))

type Answer = () => Response | Promise<Response>

const memberNames = new Map([["m1", "Alice"]])
const previewBody = {
  seasonYear: 2026,
  summary: {
    requested: 1,
    previewed: 1,
    changed: 1,
    unchanged: 0,
    skipped: 0,
    ageTierChanges: 0,
    linkedGuestBlocks: 0,
    affectedTotals: { futureConfirmedBookings: 0, draftBookings: 0, waitlistRecords: 0 },
  },
  members: [
    {
      memberId: "m1",
      name: "Alice",
      previewToken: "tok-1",
      affectedCounts: { futureConfirmedBookings: 0, draftBookings: 0, waitlistRecords: 0 },
      changed: true,
      categoryChanged: true,
      currentAgeTier: "ADULT",
      resultingAgeTier: "ADULT",
      ageTierChanged: false,
      linkedGuestBlocked: false,
      linkedGuestBookings: { count: 0 },
      currentSeasonSubscription: { status: "NO_RECORD", hasInvoice: false, alreadyBilled: false },
      newCategory: { id: "cat-couple", name: "Couple" },
    },
  ],
  skipped: [],
}

/**
 * Every request answers its own success body except the one under test:
 * `refuse` is the url test for the write that is refused, answered by
 * `answer`.
 */
function stubFetch(refuse: (url: string) => boolean, answer: Answer) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (refuse(url)) return answer()
      if (url === "/api/admin/membership-types") {
        return Response.json({
          membershipTypes: [{ id: "type-a", name: "Full", isActive: true }],
          currentSeasonYear: 2026,
        })
      }
      if (url.endsWith("/preview")) return Response.json(previewBody)
      return Response.json({})
    }),
  )
}

/** Shows what the dialog hands its page's `onError`, as the page banner would. */
function WithBanner({ children }: { children: (onError: (message: string) => void) => ReactNode }) {
  const [message, setMessage] = useState("")
  return (
    <>
      <p role="alert">{message}</p>
      {children(setMessage)}
    </>
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("member bulk change dialog", () => {
  const submit = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/bulk-update"), answer)
    render(
      <WithBanner>
        {(onError) => (
          <MemberBulkDialog
            open
            action="reactivate"
            selectedIds={new Set(["m1"])}
            memberNames={memberNames}
            onOpenChange={vi.fn()}
            onUpdated={vi.fn()}
            onError={onError}
          />
        )}
      </WithBanner>,
    )
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }))
  }

  itWordsA403Save({ submit })
  itShowsEveryRefusal({ submit, fallback: "Bulk update failed" })
})

describe("member bulk membership type dialog", () => {
  const renderDialog = async () => {
    render(
      <WithBanner>
        {(onError) => (
          <MemberBulkMembershipDialog
            open
            selectedIds={new Set(["m1"])}
            memberNames={memberNames}
            onOpenChange={vi.fn()}
            onComplete={vi.fn()}
            onError={onError}
          />
        )}
      </WithBanner>,
    )
    await screen.findByRole("option", { name: "Full" })
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "type-a" } })
  }
  const preview = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/preview"), answer)
    await renderDialog()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
  }
  const save = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/bulk-membership-type"), answer)
    await renderDialog()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await waitFor(() => screen.getByRole("button", { name: "Continue" }))
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "season start" } })
    fireEvent.click(screen.getByRole("button", { name: "Confirm change" }))
  }

  describe("preview", () => {
    itWordsA403Save({ submit: preview })
    itShowsEveryRefusal({ submit: preview, fallback: "Preview failed" })
  })
  describe("save", () => {
    itWordsA403Save({ submit: save })
    itShowsEveryRefusal({ submit: save, fallback: "Bulk membership change failed" })
  })
})

describe("member bulk subscription category dialog", () => {
  const renderDialog = () => {
    render(
      <WithBanner>
        {(onError) => (
          <MemberBulkSubscriptionCategoryDialog
            open
            selectedIds={new Set(["m1"])}
            memberNames={memberNames}
            subscriptionCategories={[
              { id: "cat-couple", key: "couple", name: "Couple", isActive: true },
            ]}
            onOpenChange={vi.fn()}
            onComplete={vi.fn()}
            onError={onError}
          />
        )}
      </WithBanner>,
    )
    fireEvent.change(screen.getAllByRole("combobox")[0], { target: { value: "cat-couple" } })
  }
  const preview = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/preview"), answer)
    renderDialog()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
  }
  const save = async (answer: Answer) => {
    stubFetch((url) => url.endsWith("/bulk-subscription-category"), answer)
    renderDialog()
    fireEvent.click(screen.getByRole("button", { name: "Preview" }))
    await waitFor(() => screen.getByRole("button", { name: "Continue" }))
    fireEvent.click(screen.getByRole("button", { name: "Continue" }))
    fireEvent.change(screen.getByLabelText(/Reason/), { target: { value: "couples" } })
    fireEvent.click(screen.getByRole("button", { name: "Confirm change" }))
  }

  describe("preview", () => {
    itWordsA403Save({ submit: preview })
    itShowsEveryRefusal({ submit: preview, fallback: "Preview failed" })
  })
  describe("save", () => {
    itWordsA403Save({ submit: save })
    itShowsEveryRefusal({ submit: save, fallback: "Bulk category change failed" })
  })
})

describe("member password email dialog", () => {
  const send = (target: { inviteIds: string[]; resetIds: string[] }, button: string, path: string) =>
    async (answer: Answer) => {
      stubFetch((url) => url.endsWith(path), answer)
      render(
        <MemberPasswordActionDialog
          open
          target={{ label: "1 member", resendInviteIds: [], ...target }}
          onOpenChange={vi.fn()}
          onComplete={vi.fn()}
        />,
      )
      fireEvent.click(screen.getByRole("button", { name: button }))
    }
  const invite = send({ inviteIds: ["m1"], resetIds: [] }, "Send Invite", "/send-setup-invite")
  const reset = send({ inviteIds: [], resetIds: ["m1"] }, "Send Reset Email", "/send-password-reset")

  describe("setup invite", () => {
    itWordsA403Save({ submit: invite })
    itShowsEveryRefusal({ submit: invite, fallback: "Failed to send setup invite" })
  })
  describe("password reset", () => {
    itWordsA403Save({ submit: reset })
    itShowsEveryRefusal({ submit: reset, fallback: "Failed to send password reset" })
  })
})
