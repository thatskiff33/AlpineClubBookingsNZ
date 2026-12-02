// @vitest-environment jsdom

/**
 * The shared paging hook owns which page is on screen (#5361, INV-OPS-020).
 *
 * Every screen on the hook renders its rows only through `rowsFor`, which
 * hands them back only for the page received and not since failed, and the
 * pager's range line follows the same rule, so after a failed read the rows,
 * the line and the pager all describe the page the officer asked for. Every
 * screen reports a failed read with `fail`, a refresh of the page already
 * shown included. `loadError` is the failed page's own: it stays through a
 * retry of that page and goes as soon as the officer moves elsewhere. These
 * cases drive the hook the way every screen does (`beginLoad`, then `receive`
 * or `fail`); the admin queue census holds each screen to `rowsFor`.
 */
import { act, renderHook } from "@testing-library/react"
import { describe, expect, it } from "vitest"

import { useAdminQueuePage } from "@/components/admin/use-admin-queue-page"

const PAGE = { pageSize: 25, total: 60 }
const ROWS = ["row a", "row b"]

/** Whether the hook would hand a screen its rows now. */
function showsRows(result: Hook): boolean {
  const handed = result.current.rowsFor(ROWS)
  if (handed !== null) expect(handed).toBe(ROWS)
  return handed !== null
}

function setup() {
  return renderHook(({ filterKey }) => useAdminQueuePage({ filterKey }), {
    initialProps: { filterKey: "OPEN" },
  })
}

type Hook = ReturnType<typeof setup>["result"]

/** One successful read of the page now asked for. */
function readOk(result: Hook, rowCount = 25) {
  act(() => {
    result.current.beginLoad()
  })
  act(() => {
    result.current.receive(PAGE, rowCount)
  })
}

/** One failed read of the page now asked for. */
function readFails(result: Hook, message = "The server could not answer just now. Try again.") {
  act(() => {
    result.current.beginLoad()
  })
  act(() => {
    result.current.fail(message)
  })
}

function goTo(result: Hook, page: number) {
  act(() => {
    result.current.setPage(page)
  })
}

describe("useAdminQueuePage: a failed page read (#5361)", () => {
  it("shows a received page's rows and range", () => {
    const { result } = setup()
    readOk(result)

    expect(showsRows(result)).toBe(true)
    expect(result.current.loadError).toBeNull()
    expect(result.current.pagination?.summary).toBe("Showing 1–25 of 60")
  })

  it("a failed second-page read hides page 1's rows and range but keeps the pager on page 2", () => {
    const { result } = setup()
    readOk(result)
    goTo(result, 2)

    // While page 2 is loading the line already stops claiming page 1's range.
    expect(showsRows(result)).toBe(false)
    expect(result.current.pagination?.summary).toBeUndefined()

    readFails(result)

    expect(result.current.page).toBe(2)
    expect(showsRows(result)).toBe(false)
    expect(result.current.loadError).toBe("The server could not answer just now. Try again.")
    expect(result.current.pagination).toMatchObject({ page: 2, totalPages: 3 })
    expect(result.current.pagination?.summary).toBeUndefined()
  })

  it("a failed first-page read has an error, no rows and no pager", () => {
    const { result } = setup()
    readFails(result, "The server could not be reached.")

    expect(result.current.loadError).toBe("The server could not be reached.")
    expect(showsRows(result)).toBe(false)
    expect(result.current.pagination).toBeNull()
  })

  it("a failed refresh of the page already shown stops handing out its rows", () => {
    const { result } = setup()
    readOk(result)
    readFails(result)

    expect(showsRows(result)).toBe(false)
    expect(result.current.pagination?.summary).toBeUndefined()
  })

  it("a failed refresh straight after a recorded decision keeps the page shown (#2597)", () => {
    const { result } = setup()
    readOk(result)
    act(() => {
      result.current.beginLoad()
    })
    let said = ""
    act(() => {
      said = result.current.fail("The queue could not be refreshed.", { afterRecordedDecision: true })
    })

    // The screen's recovery warning carries the failure; the rows stay.
    expect(said).toBe("The queue could not be refreshed.")
    expect(result.current.loadError).toBeNull()
    expect(showsRows(result)).toBe(true)
    expect(result.current.pagination?.summary).toBe("Showing 1–25 of 60")
  })

  it("Retry keeps the error through its own read, then a success shows the page asked for", () => {
    const { result } = setup()
    readOk(result)
    goTo(result, 2)
    readFails(result)

    // The retry reads page 2 again; the error stays mounted while it runs.
    act(() => {
      result.current.beginLoad()
    })
    expect(result.current.page).toBe(2)
    expect(result.current.loadError).not.toBeNull()

    act(() => {
      result.current.receive(PAGE, 25)
    })
    expect(result.current.loadError).toBeNull()
    expect(showsRows(result)).toBe(true)
    expect(result.current.pagination?.summary).toBe("Showing 26–50 of 60")
  })

  it("moving to another page after a failed read drops the error at once", () => {
    const { result } = setup()
    readOk(result)
    goTo(result, 2)
    readFails(result)
    goTo(result, 3)

    expect(result.current.loadError).toBeNull()
    expect(showsRows(result)).toBe(false)

    readOk(result, 10)
    expect(showsRows(result)).toBe(true)
    expect(result.current.pagination?.summary).toBe("Showing 51–60 of 60")

    // Back on page 2, the old failure does not come back.
    goTo(result, 2)
    expect(result.current.loadError).toBeNull()
  })

  it("starting another page's read ends the old failure, even before it answers", () => {
    const { result } = setup()
    readOk(result)
    goTo(result, 2)
    readFails(result)
    goTo(result, 3)
    act(() => {
      result.current.beginLoad()
    })
    // Straight back to page 2 while page 3 is still in flight: no stale error.
    goTo(result, 2)

    expect(result.current.loadError).toBeNull()
  })

  it("a filter change drops the error and starts on page 1", () => {
    const { result, rerender } = setup()
    readOk(result)
    goTo(result, 2)
    readFails(result)
    rerender({ filterKey: "IN_PROGRESS" })

    expect(result.current.page).toBe(1)
    expect(result.current.loadError).toBeNull()
    expect(showsRows(result)).toBe(false)
  })
})
