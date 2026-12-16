// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { adminHref, getAdminPage } from "@/lib/admin-hubs"
import { ownAddressWrites, startAt } from "@/test/own-address"
import { useMembersQueryState } from "./use-members-query-state"

// The hooks read jsdom's address bar and follow the page's own writes to it.
vi.mock("next/navigation", async () => (await import("@/test/own-address")).addressNavigation)

let writes: ReturnType<typeof ownAddressWrites>

/** Opens the page at `href`, counting address writes from then on. */
function openAt(href: string) {
  startAt(href)
  writes = ownAddressWrites()
}

function Harness() {
  const state = useMembersQueryState()
  return (
    <>
      <output data-testid="state">
        {JSON.stringify({
          search: state.search,
          page: state.page,
          sortBy: state.sortBy,
          sortDir: state.sortDir,
          filters: state.filters,
        })}
      </output>
      <input
        type="search"
        value={state.search}
        onChange={(event) => state.setSearch(event.target.value)}
      />
      <button type="button" onClick={state.resetDataset}>Reset members</button>
    </>
  )
}

// Every test starts on the canonical Members page with no query.
beforeEach(() => {
  openAt(adminHref("members"))
})

describe("useMembersQueryState Reset", () => {
  it("resets search, filters, sort, and page while preserving unknown URL keys", async () => {
    openAt(
      `${adminHref("members")}?futureContext=keep&q=Aroha&role=ADMIN&contactability=unreachable&subscriptionCategory=none&sortBy=email&sortDir=desc&page=3`,
    )

    render(<Harness />)
    fireEvent.click(screen.getByRole("button", { name: "Reset members" }))

    await waitFor(() => {
      const state = JSON.parse(screen.getByTestId("state").textContent ?? "{}")
      expect(state.search).toBe("")
      expect(state.page).toBe(1)
      expect(state.sortBy).toBe("name")
      expect(state.sortDir).toBe("asc")
      // Twelve since #5248 added `subscriptionCategory` (eleven since #2716
      // added `contactability`, the filter the stuck-states dashboard deep-links into). Counting rather than naming them
      // is deliberate: a filter added without a reset path is the bug this pins,
      // and a count catches one that a name list would be updated to excuse.
      expect(Object.values(state.filters)).toEqual(Array(12).fill(""))
    })

    await waitFor(() => {
      const url = new URL(writes.last() ?? "", "http://localhost")
      expect(url.searchParams.get("futureContext")).toBe("keep")
      for (const key of [
        "q",
        "role",
        "contactability",
        "subscriptionCategory",
        "sortBy",
        "sortDir",
        "page",
      ]) {
        expect(url.searchParams.has(key)).toBe(false)
      }
    })
  })
})

// A write of the URL the page is already on used to be a soft navigation, which
// the E2E axe audit intermittently caught as document-title (#5155).
describe("useMembersQueryState URL sync on mount", () => {
  it.each([
    ["no query", ""],
    ["a canonical filtered query", "q=Aroha&sortBy=email&sortDir=desc&role=ADMIN"],
  ])("does not navigate when the URL is already canonical (%s)", async (_label, search) => {
    openAt(`${adminHref("members")}?${search}`)

    render(<Harness />)
    // Outlast the 300 ms search debounce, which re-runs the sync effect.
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(writes.spy).not.toHaveBeenCalled()
  })

  it("rewrites a non-canonical URL to the canonical one", async () => {
    openAt(`${adminHref("members")}?role=ADMIN&q=Aroha&page=1&sortBy=name&futureContext=keep`)

    render(<Harness />)

    await waitFor(() => expect(writes.spy).toHaveBeenCalled())
    expect(writes.last()).toBe(`${adminHref("members")}?futureContext=keep&q=Aroha&role=ADMIN`)
  })

  // Either address of the page is the page: with the admin hubs switch off the
  // browser holds the old address, once on the hub address, and a render that
  // reads the other form must not write the URL already shown.
  it.each([
    ["the old address", getAdminPage("members").oldPath],
    ["the hub address", getAdminPage("members").hubPath],
  ])("does not navigate when the path is %s", async (_label, pathname) => {
    openAt(pathname)

    render(<Harness />)
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(writes.spy).not.toHaveBeenCalled()
  })

  // Only the query is the hook's to write: the path stays the browser's own,
  // whichever served form of the page it shows (docs/ARCHITECTURE.md).
  it("writes only the query, keeping the path the browser shows", async () => {
    openAt(`${getAdminPage("members").oldPath}?page=1&q=Aroha`)

    render(<Harness />)

    await waitFor(() => expect(writes.spy).toHaveBeenCalled())
    expect(writes.last()).toBe(`${getAdminPage("members").oldPath}?q=Aroha`)
  })
})

// #5295: the search box waits 300 ms before it searches, and the wait also ran
// once on opening, sending `?page=3` back to page 1 although nobody typed.
describe("useMembersQueryState search wait", () => {
  function shownState() {
    return JSON.parse(screen.getByTestId("state").textContent ?? "{}")
  }

  it("keeps the page the address opened on past the wait", async () => {
    openAt(`${adminHref("members")}?page=3`)

    render(<Harness />)
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(shownState().page).toBe(3)
    expect(writes.spy).not.toHaveBeenCalled()
  })

  it("keeps the page with a search in the address too", async () => {
    openAt(`${adminHref("members")}?q=Aroha&page=3`)

    render(<Harness />)
    await new Promise((resolve) => setTimeout(resolve, 400))

    expect(shownState()).toMatchObject({ search: "Aroha", page: 3 })
    expect(writes.spy).not.toHaveBeenCalled()
  })

  it("returns to page 1 when the officer types a new search", async () => {
    openAt(`${adminHref("members")}?page=3`)

    render(<Harness />)
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "Aroha" } })
    expect(shownState().page).toBe(3)

    await waitFor(() => expect(shownState().page).toBe(1))
    await waitFor(() => expect(writes.last()).toBe(`${adminHref("members")}?q=Aroha`))
  })
})
