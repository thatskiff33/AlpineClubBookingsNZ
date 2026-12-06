"use client"

import { useCallback, useEffect, useRef } from "react"

/**
 * A Xero setup section's automatic load, latched to run once per opening
 * (ALP-591, #5203). It fires when the section is `active` (connected and
 * open), its data is still `needed`, and no load is `busy`. After a failed or
 * empty load nothing more is requested until the admin acts: without the latch
 * the effect re-fired each time `busy` settled, so a failing read looped. The
 * latch re-arms when the section closes or Xero disconnects; the returned
 * `rearm` lets a control that clears the data (Reset) ask for one more load.
 *
 * `refreshToken` (#5359): the page raises it when what a section shows may
 * have changed. A section also loads, once, when the token differs from the
 * one its last load started under: at once if it is open (after any load in
 * flight settles), or on its next opening if the change came while it was
 * closed. So an opening is still at most one automatic request, and a reopen
 * never shows figures older than the page's last refresh.
 *
 * `queryKey` (#5723): what a section with filters is asking for, such as its
 * request's query string. A change is stale the same way a new token is, so a
 * filter or page change reloads once, waiting for any load in flight.
 */
export function useAutoLoadOncePerOpening(input: {
  active: boolean
  needed: boolean
  busy: boolean
  load: () => Promise<void>
  refreshToken?: number
  queryKey?: string
}): { rearm: () => void } {
  const { active, needed, busy, load, refreshToken = 0, queryKey = "" } = input
  const attemptedRef = useRef(false)
  const loadedTokenRef = useRef(refreshToken)
  const loadedQueryKeyRef = useRef(queryKey)
  useEffect(() => {
    if (!active) {
      attemptedRef.current = false
      return
    }
    if (busy) return
    const stale = loadedTokenRef.current !== refreshToken || loadedQueryKeyRef.current !== queryKey
    if (!stale && (attemptedRef.current || !needed)) return
    attemptedRef.current = true
    loadedTokenRef.current = refreshToken
    loadedQueryKeyRef.current = queryKey
    void load()
  }, [active, busy, load, needed, queryKey, refreshToken])
  const rearm = useCallback(() => {
    attemptedRef.current = false
  }, [])
  return { rearm }
}
