// @vitest-environment jsdom

// #5347: a refused member import words itself the one way every admin screen
// does. A worded 403 keeps its own sentence, a bare 403 shows the shared
// reason (never the raw word "Forbidden"), a 4xx shows the server's sentence,
// and a 5xx or an unreadable reply shows "Import failed".

import "@testing-library/jest-dom/vitest"
import { useState, type ComponentProps, type ReactNode } from "react"
import { cleanup, fireEvent, render, screen } from "@/lib/__tests__/support/club-time-render"
import { afterEach, describe, vi } from "vitest"
import {
  itShowsEveryRefusal,
  itWordsA403Save,
} from "@/lib/__tests__/support/failed-write-cases"
import { MemberImportDialog } from "../member-import-dialog"

vi.mock("@/components/confirm-its-you", () => ({
  fetchWithRecentAuth: (...args: Parameters<typeof fetch>) => fetch(...args),
}))
vi.mock("@/lib/use-member-fields-settings", async () => {
  const { DEFAULT_MEMBER_FIELDS_SETTINGS } = await import("@/config/member-fields")
  return { useMemberFieldsSettings: () => DEFAULT_MEMBER_FIELDS_SETTINGS }
})
vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ children, open }: { children: ReactNode; open?: boolean }) =>
    open ? <div role="dialog">{children}</div> : null,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}))
vi.mock("@/components/ui/checkbox", () => ({
  Checkbox: ({
    checked,
    onCheckedChange,
    ...props
  }: Omit<ComponentProps<"input">, "onChange"> & {
    onCheckedChange?: (checked: boolean) => void
  }) => (
    <input
      type="checkbox"
      checked={Boolean(checked)}
      onChange={(event) => onCheckedChange?.(event.currentTarget.checked)}
      {...props}
    />
  ),
}))
vi.mock("@/components/ui/select", () => ({
  Select: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectItem: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectTrigger: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  SelectValue: () => <span />,
}))

function Banner() {
  const [message, setMessage] = useState("")
  return (
    <>
      <p role="alert">{message}</p>
      <MemberImportDialog open onOpenChange={vi.fn()} onImported={vi.fn()} onError={setMessage} />
    </>
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe("member import dialog", () => {
  const submit = async (answer: () => Response | Promise<Response>) => {
    vi.stubGlobal("fetch", vi.fn(async () => answer()))
    render(<Banner />)
    const file = new File(["First Name,Last Name,Email\nNew,User,new@test.com"], "members.csv", {
      type: "text/csv",
    })
    fireEvent.change(screen.getByLabelText("CSV File"), { target: { files: [file] } })
    await screen.findByText("members.csv")
    fireEvent.click(screen.getByRole("button", { name: /Continue/ }))
    fireEvent.click(screen.getByRole("button", { name: /Validate/ }))
    await screen.findByText("Rows Ready")
    fireEvent.click(screen.getByRole("button", { name: /Import 1 Member/ }))
  }

  itWordsA403Save({ submit })
  itShowsEveryRefusal({ submit, fallback: "Import failed" })
})
