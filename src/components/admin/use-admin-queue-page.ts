"use client"

import { useCallback, useMemo, useRef, useState } from "react"

import type { PaginationProps } from "@/components/admin/admin-pagination"
import {
  ADMIN_LIST_DEFAULT_PAGE_SIZE,
  adminListPage,
  formatAdminListRange,
} from "@/lib/admin-list-page"

interface QueuePageState {
  filterKey: string
  page: number
}

/** The page whose rows the screen last received, with the route's paging keys. */
interface ShownPage extends QueuePageState {
  pageSize: number
  total: number
}

/** The page whose read failed, and the sentence the screen shows for it. */
interface FailedRead extends QueuePageState {
  message: string
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null
}

function isPage(read: QueuePageState | null, filterKey: string, page: number): boolean {
  return read !== null && read.filterKey === filterKey && read.page === page
}

/**
 * Client paging for a row-capped officer queue (INV-OPS-020, #4960).
 *
 * The page belongs to one filter: when `filterKey` changes the effective page
 * is 1 straight away, so the list's fetch effect runs once with the reset page
 * rather than once stale and once reset, and the stored page is reset during
 * that render, so returning to an earlier filter starts on page 1 as well.
 * `receive` records the rows' page and total from the route's `adminListPage`
 * keys and steps back a page when a decision emptied the last one. `beginLoad`
 * marks a list read and answers whether it is still the newest, so a slower
 * response for a page or filter the officer has left never replaces the one
 * now shown: every screen that pages through this hook calls it at the top of
 * its list read and checks it before each state write, error and loading end.
 *
 * The hook owns which page is on screen (#5361). A screen renders its rows
 * only through `rowsFor(rows)`, which hands them back only once the page now
 * asked for has been received and has not since failed, and answers null
 * otherwise (loading, failed, or another page's rows still in state), so the
 * previous page's rows never sit under the next page's pager. Every failed
 * list read is reported with `fail`, a refresh of the page already shown
 * included, so after any failed read the screen shows its error and no rows.
 * The one exception is the refresh a screen runs straight after an officer's
 * decision the server recorded, wholly or in part (#2597): the screen has
 * already applied that decision to its rows and raised a recovery warning
 * that points at them, so if the refresh fails it keeps the page it was
 * showing, the officer can carry on with the other rows, and the warning says
 * the list could not be refreshed. Such a read reports its failure with
 * `fail(message, { afterRecordedDecision: true })`, which leaves the page
 * shown. `fail` answers the message, so a screen can show it in the same line.
 * The pager's range line ("26–50 of 60") follows the same rule, falling back
 * to "Page 2 of 3" while that page is loading or failed; its buttons stay on a
 * failed later page, so the officer can move. A failed first page has no total
 * yet, so it has no pager. `fail` records the failed read's sentence against
 * its filter and page; `loadError` answers it only while that page is the one
 * asked for, so the error goes as soon as the officer moves to another page or
 * filter, stays through a retry of the same page, and clears when the page is
 * received. A screen says it with the shared `AdminLoadError` in place of its
 * rows (its "Try again" re-runs the screen's own read, which reads the page
 * asked for), so every failed read, a first page included, can be tried again;
 * the component must stay mounted through its retry, which `loadError` does.
 * `pagination` is the props for the shared
 * `Pagination`, with the total line shown even on a single page. A screen
 * renders it outside its loading branch, so the pager is the same element,
 * with focus, through a page change.
 */
export function useAdminQueuePage({
  filterKey,
  initialPage = 1,
}: {
  filterKey: string
  initialPage?: number
}) {
  const [state, setState] = useState<QueuePageState>(() => ({
    filterKey,
    page: initialPage,
  }))
  const [shown, setShown] = useState<ShownPage | null>(null)
  const [failed, setFailed] = useState<FailedRead | null>(null)

  if (state.filterKey !== filterKey) setState({ filterKey, page: 1 })
  const page = state.filterKey === filterKey ? state.page : 1

  const setPage = useCallback(
    (nextPage: number) => {
      setState({ filterKey, page: Math.max(1, Math.floor(nextPage)) })
    },
    [filterKey],
  )

  /**
   * Record a queue response. Returns false when the requested page came back
   * empty past page 1 and the hook has stepped back to the new last page; the
   * caller's fetch effect then reloads that page.
   */
  const receive = useCallback(
    (body: unknown, rowCount: number): boolean => {
      const record = (body ?? {}) as Record<string, unknown>
      const pageSize = readNumber(record.pageSize) ?? ADMIN_LIST_DEFAULT_PAGE_SIZE
      const total = readNumber(record.total) ?? (page - 1) * pageSize + rowCount
      setShown({ filterKey, page, pageSize, total })
      setFailed(null)
      if (rowCount === 0 && page > 1) {
        const lastPage = Math.max(1, adminListPage({ page, pageSize, total }).totalPages)
        if (lastPage < page) {
          setState({ filterKey, page: lastPage })
          return false
        }
      }
      return true
    },
    [filterKey, page],
  )

  /** Record that the read for the current filter and page failed, and why. */
  const fail = useCallback(
    (message: string, { afterRecordedDecision = false } = {}): string => {
      if (!afterRecordedDecision) setFailed({ filterKey, page, message })
      return message
    },
    [filterKey, page],
  )

  const loadSeqRef = useRef(0)
  const beginLoad = useCallback(() => {
    const seq = ++loadSeqRef.current
    // A read for another page or filter ends the old failure; a retry of the
    // failed page keeps it until that page is received.
    setFailed((previous) => (isPage(previous, filterKey, page) ? previous : null))
    return () => seq === loadSeqRef.current
  }, [filterKey, page])

  const current = shown && shown.filterKey === filterKey ? shown : null
  const loadError = failed && isPage(failed, filterKey, page) ? failed.message : null
  const showsPage = isPage(shown, filterKey, page) && loadError === null

  /** The screen's rows for the page asked for, or null until that page is in. */
  const rowsFor = useCallback(<Rows>(rows: Rows): Rows | null => (showsPage ? rows : null), [showsPage])

  const pagination = useMemo<PaginationProps | null>(() => {
    if (!current) return null
    const { totalPages } = adminListPage({
      page,
      pageSize: current.pageSize,
      total: current.total,
    })
    return {
      page,
      totalPages,
      onPageChange: setPage,
      // Left unset until this page's rows are shown, so the line falls back
      // to "Page N of M" rather than a range of rows the screen is not showing.
      summary: showsPage
        ? formatAdminListRange({
            page,
            pageSize: current.pageSize,
            total: current.total,
          })
        : undefined,
      showSummaryOnSinglePage: true,
    }
  }, [current, page, showsPage, setPage])

  return {
    page,
    setPage,
    receive,
    fail,
    beginLoad,
    rowsFor,
    loadError,
    total: current?.total ?? null,
    pagination,
  }
}

/**
 * Read one deep-linked record from its queue route when it is not on the page
 * the list loaded, so the panel can pin it above the page (INV-OPS-020). Reads
 * across every status so a link still lands whatever filter is showing.
 * Answers null when there is no deep link, the record is already on the page,
 * it is gone, or the read fails; the list itself is unaffected.
 */
export async function fetchOffPageQueueRecord<Row extends { id: string }>(
  route: string,
  recordKey: "bookingId" | "requestId",
  recordId: string | null,
  pageRows: readonly Row[],
): Promise<Row | null> {
  if (!recordId || pageRows.some((row) => row.id === recordId)) return null
  try {
    const params = new URLSearchParams({ status: "ALL", [recordKey]: recordId, pageSize: "1" })
    const response = await fetch(`${route}?${params.toString()}`)
    if (!response.ok) return null
    const body = (await response.json()) as { data?: unknown }
    const rows = Array.isArray(body?.data) ? (body.data as Row[]) : []
    return rows.find((row) => row.id === recordId) ?? null
  } catch {
    return null
  }
}
