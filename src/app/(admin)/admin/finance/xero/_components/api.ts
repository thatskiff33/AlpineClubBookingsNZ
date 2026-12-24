"use client"

import { XERO_VIEW_FORBIDDEN } from "../../_lib/finance-refusals"
import { xeroLoadSentence, xeroWriteSentence } from "../../_lib/xero-refusals"

type ErrorBody = {
  error?: string
  message?: string
  warning?: string
}

export const XERO_ACTION_NETWORK_ERROR =
  "The service could not be reached. Your selections are still here. Check the current status, then try again."

async function readJson<T>(res: Response): Promise<T> {
  return (await res.json()) as T
}

async function readOptionalJson<T>(res: Response, fallback: T): Promise<T> {
  try {
    return (await res.json()) as T
  } catch {
    return fallback
  }
}

// What a bare 403 on a read says (#5347). Every `/api/admin/xero` read is
// Finance view; the few other reads these panels make (members, bookings,
// membership types, age tiers) each name their own area's access, so they say
// no more than that the role cannot view it.
const OTHER_VIEW_FORBIDDEN = "Your admin role cannot view this. Refresh the page to see the latest permissions."

// The Xero routes are the one admin surface whose refusals sometimes carry a
// `message` key rather than `error`. That second key is read here, once, and
// only as the fallback the shared rule is handed: a blank or non-text `error`
// then lands on `message`, and a blank or non-text `message` on the caller's
// own sentence — never on an empty alert or "[object Object]" (#3445).
function fallbackOf(data: ErrorBody | null, fallback: string): string {
  const message = typeof data?.message === "string" ? data.message.trim() : ""
  return message === "" ? fallback : message
}

/**
 * A refused request as the sentence the panel shows (#5347): the shared reading
 * of `xero-refusals.ts`, a read's bare 403 naming the access its route needs.
 */
function refusalSentence(url: string, method: string | undefined, status: number, data: ErrorBody | null, fallback: string): string {
  const own = fallbackOf(data, fallback)
  if ((method ?? "GET").toUpperCase() !== "GET") return xeroWriteSentence(status, data, own)
  return xeroLoadSentence(status, data, own, url.startsWith("/api/admin/xero") ? XERO_VIEW_FORBIDDEN : OTHER_VIEW_FORBIDDEN)
}

/**
 * A refused request, with the reply's HTTP status and its own parsed body
 * (`null` when it was not JSON). A caller can read a field a route adds beside
 * `error`, such as the account mapping save's `key` (#5235), and a staged
 * section can hand both to the shared refusal reading (`saveRefusalFromBody`)
 * without telling a 403 from its wording (#5752).
 */
export class XeroRequestError extends Error {
  constructor(message: string, readonly status: number, readonly body: unknown) {
    super(message)
    this.name = "XeroRequestError"
  }
}

export async function fetchJson<T>(url: string, options?: RequestInit, fallbackMessage = "Request failed"): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, options)
  } catch {
    throw new Error(XERO_ACTION_NETWORK_ERROR)
  }
  if (!res.ok) {
    const data = await readOptionalJson<ErrorBody | null>(res, null)
    throw new XeroRequestError(refusalSentence(url, options?.method, res.status, data, fallbackMessage), res.status, data)
  }
  // A read's 200 that is not JSON (a sign-in page) is no answer: the caller's words, never the parser's (#5347).
  if ((options?.method ?? "GET").toUpperCase() === "GET") {
    return readJson<T>(res).catch(() => { throw new Error(fallbackMessage) })
  }
  return readJson<T>(res)
}

export async function postJson<T>(url: string, body?: unknown, fallbackMessage = "Request failed"): Promise<T> {
  return fetchJson<T>(
    url,
    {
      method: "POST",
      headers: body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    },
    fallbackMessage
  )
}

export type ActionResponse = {
  message?: string
  warning?: string
  memberId?: string
  memberFirstName?: string
  memberLastName?: string
  memberEmail?: string
  active?: boolean
  xeroContactId?: string
}
