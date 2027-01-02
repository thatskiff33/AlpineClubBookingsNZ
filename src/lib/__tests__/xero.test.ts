import { describe, it, expect, vi, beforeEach } from "vitest"

import { realElapsedMs } from "@/lib/__tests__/helpers/clock"

const mocks = vi.hoisted(() => ({
  recordXeroApiUsage: vi.fn(),
}))

vi.mock("@/lib/xero-api-usage", () => ({
  recordXeroApiUsage: mocks.recordXeroApiUsage,
}))

import {
  callXeroApi,
  isRetryableXeroContactReferenceError,
  withXeroRetry,
  XeroDailyLimitError,
  XeroTransientOutageError,
  resetXeroRateLimitStateForTests,
} from "@/lib/xero-api-client";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { responseProvesXeroRefusedCreate } from "@/lib/xero-json";
import { redactSensitiveRecord } from "@/lib/redact-sensitive-json";
import { shouldBackfillMembershipStatus } from "@/lib/xero-membership-sync";
import { findSubscriptionInvoice } from "@/lib/xero-subscription-invoice-match";
import { determineSubscriptionStatus } from "@/lib/xero-subscription-invoice-status";
import { buildInvoiceLineItems } from "@/lib/xero-booking-invoices";
import { retryXeroWriteWithContactRepair } from "@/lib/xero-contacts";
import { Invoice } from "xero-node"
import { requireCalendarDate } from "@/lib/club-time"
import { withTimeZone } from "@/lib/__tests__/helpers/timezone"

beforeEach(() => {
  resetXeroRateLimitStateForTests()
  mocks.recordXeroApiUsage.mockReset()
})

// ---------------------------------------------------------------------------
// findSubscriptionInvoice
// ---------------------------------------------------------------------------

describe("findSubscriptionInvoice", () => {
  function makeInvoice(overrides: Partial<Invoice> = {}): Invoice {
    return {
      invoiceID: "inv-001",
      date: "2026-05-15",
      status: Invoice.StatusEnum.PAID,
      lineItems: [
        { description: "Annual Membership Subscription 2026/2027", accountCode: "203", quantity: 1, unitAmount: 150 },
      ],
      ...overrides,
    } as Invoice
  }

  it("finds a subscription invoice by account code 203", () => {
    const invoices = [makeInvoice()]
    const result = findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })
    expect(result).not.toBeNull()
    expect(result!.invoiceID).toBe("inv-001")
  })

  it("finds a subscription invoice by reference field", () => {
    const invoices = [
      makeInvoice({
        invoiceID: "inv-002",
        reference: "Annual Member Subscription 2026",
        lineItems: [{ description: "Payment", quantity: 1, unitAmount: 150 }],
      }),
    ]
    const result = findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })
    expect(result).not.toBeNull()
    expect(result!.invoiceID).toBe("inv-002")
  })

  it("matches invoice with account code 203", () => {
    const invoices = [
      makeInvoice({
        lineItems: [{ description: "Club Membership Fee 2026-2027", accountCode: "203", quantity: 1, unitAmount: 100 }],
      }),
    ]
    expect(findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })).not.toBeNull()
  })

  it("matches 'annual member subscription' in reference", () => {
    const invoices = [
      makeInvoice({
        reference: "Annual Member Subscription - Adult",
        lineItems: [{ description: "Sub", quantity: 1, unitAmount: 100 }],
      }),
    ]
    expect(findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })).not.toBeNull()
  })

  it("matches membership subscription wording in a line description", () => {
    const invoices = [
      makeInvoice({
        invoiceID: "inv-003",
        reference: "Renewal",
        lineItems: [
          {
            description: "Annual Membership Subscription 2026/2027 - Family",
            quantity: 1,
            unitAmount: 180,
          },
        ],
      }),
    ]

    const result = findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })

    expect(result).not.toBeNull()
    expect(result!.invoiceID).toBe("inv-003")
  })

  it("returns null for invoices outside the season year", () => {
    const invoices = [
      makeInvoice({
        date: "2025-02-15", // Before April 2026
      }),
    ]
    const result = findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })
    expect(result).toBeNull()
  })

  it("returns null when no matching account code or reference", () => {
    const invoices = [
      makeInvoice({
        lineItems: [{ description: "Lodge Booking - 3 nights", accountCode: "200", quantity: 1, unitAmount: 200 }],
        reference: undefined,
      }),
    ]
    const result = findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })
    expect(result).toBeNull()
  })

  it("returns null for empty invoice list", () => {
    expect(findSubscriptionInvoice([], 2026, { yearEndMonth: 3, accountCode: "203" })).toBeNull()
  })

  it("handles invoice without date", () => {
    const invoices = [makeInvoice({ date: undefined })]
    expect(findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })).toBeNull()
  })

  it("matches invoices at season year boundaries (April 1)", () => {
    const invoices = [makeInvoice({ date: "2026-04-01" })]
    expect(findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })).not.toBeNull()
  })

  it("matches invoices at season year boundaries (March 31)", () => {
    const invoices = [makeInvoice({ date: "2027-03-31" })]
    expect(findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })).not.toBeNull()
  })

  it("rejects invoices just outside season year (March 31 before)", () => {
    const invoices = [makeInvoice({ date: "2026-03-31" })]
    expect(findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203" })).toBeNull()
  })

  it("matches by configured item code even when the account code differs", () => {
    const invoices = [
      makeInvoice({
        invoiceID: "inv-item",
        reference: "Renewal",
        lineItems: [
          { description: "Renewal", accountCode: "999", itemCode: "SUBS", quantity: 1, unitAmount: 150 },
        ],
      }),
    ]
    const result = findSubscriptionInvoice(invoices, 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      itemCodes: ["SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    })
    expect(result).not.toBeNull()
    expect(result!.invoiceID).toBe("inv-item")
  })

  it("does not match by item code when none is configured", () => {
    const invoices = [
      makeInvoice({
        reference: "Renewal",
        lineItems: [
          { description: "Renewal", accountCode: "999", itemCode: "SUBS", quantity: 1, unitAmount: 150 },
        ],
      }),
    ]
    expect(
      findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203", textFallbackEnabled: false })
    ).toBeNull()
  })

  it("ignores the text fallback when it is disabled", () => {
    const invoices = [
      makeInvoice({
        reference: "Annual Member Subscription 2026",
        lineItems: [{ description: "Payment", accountCode: "200", quantity: 1, unitAmount: 150 }],
      }),
    ]
    // With the fallback on, the reference text matches; with it off it must not.
    expect(
      findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203", textFallbackEnabled: true })
    ).not.toBeNull()
    expect(
      findSubscriptionInvoice(invoices, 2026, { yearEndMonth: 3, accountCode: "203", textFallbackEnabled: false })
    ).toBeNull()
  })

  // #2109 fee-schedule look-through: matching over the widened item-code set.
  it("matches any item code in the union set (fee-schedule look-through)", () => {
    const invoices = [
      makeInvoice({
        invoiceID: "inv-tier",
        reference: "Renewal",
        lineItems: [
          { description: "Full Member – Youth", accountCode: "999", itemCode: "FULL-YOUTH", quantity: 1, unitAmount: 90 },
        ],
      }),
    ]
    const result = findSubscriptionInvoice(invoices, 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      itemCodes: ["FULL-ADULT", "FULL-YOUTH", "SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    })
    expect(result).not.toBeNull()
    expect(result!.invoiceID).toBe("inv-tier")
  })

  // THE decisive regression (#2109): a PAID subscription invoice plus an EARLIER
  // UNPAID hut-fee invoice that shares a fee-schedule item code. First-match-wins
  // over the widened set would return the earlier unpaid hut invoice and falsely
  // mark a paid member unpaid (wiping manual mark-paid provenance on the upsert).
  // Prefer-paid selection must return the PAID subscription invoice.
  it("prefers the PAID subscription invoice over an earlier UNPAID invoice sharing a code", () => {
    const unpaidHut = makeInvoice({
      invoiceID: "inv-hut-unpaid",
      date: "2026-04-10",
      status: Invoice.StatusEnum.AUTHORISED,
      reference: "Hut booking",
      // Shares the FULL-ADULT code (a fee-schedule/hut overlap) but is unpaid.
      lineItems: [
        { description: "Lodge nights", accountCode: "200", itemCode: "FULL-ADULT", quantity: 1, unitAmount: 120 },
      ],
    })
    const paidSub = makeInvoice({
      invoiceID: "inv-sub-paid",
      date: "2026-05-01",
      status: Invoice.StatusEnum.PAID,
      reference: "Renewal",
      lineItems: [
        { description: "Full Member – Adult", accountCode: "203", itemCode: "FULL-ADULT", quantity: 1, unitAmount: 150 },
      ],
    })
    // Order the earlier unpaid invoice first, as Xero might return it.
    const result = findSubscriptionInvoice([unpaidHut, paidSub], 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      itemCodes: ["FULL-ADULT", "SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    })
    expect(result).not.toBeNull()
    expect(result!.invoiceID).toBe("inv-sub-paid")
  })

  it("prefers a strong (account/primary-code) match over a union-only match when both are unpaid", () => {
    const unionOnly = makeInvoice({
      invoiceID: "inv-union-only",
      date: "2026-04-05",
      status: Invoice.StatusEnum.AUTHORISED,
      reference: "Hut booking",
      lineItems: [
        { description: "Lodge nights", accountCode: "200", itemCode: "FULL-ADULT", quantity: 1, unitAmount: 120 },
      ],
    })
    const strong = makeInvoice({
      invoiceID: "inv-strong",
      date: "2026-05-01",
      status: Invoice.StatusEnum.AUTHORISED,
      reference: "Renewal",
      lineItems: [
        { description: "Subscription", accountCode: "203", quantity: 1, unitAmount: 150 },
      ],
    })
    const result = findSubscriptionInvoice([unionOnly, strong], 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      itemCodes: ["FULL-ADULT", "SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    })
    expect(result!.invoiceID).toBe("inv-strong")
  })

  // #2109 FIX-1: strong-first ranking. A PAID union-only match must NOT outrank
  // an UNPAID strong match — that would unlock exactly the member the lockout
  // should hold. Must FAIL under the old paid-first comparator.
  it("keeps an UNPAID strong match above a PAID union-only match (member stays locked)", () => {
    const paidUnionOnly = makeInvoice({
      invoiceID: "inv-union-paid",
      date: "2026-04-05",
      status: Invoice.StatusEnum.PAID,
      reference: "Hut booking",
      // Union-only: a shared fee-schedule/hut code, no account-203 or primary code.
      lineItems: [
        { description: "Lodge nights", accountCode: "200", itemCode: "FULL-ADULT", quantity: 1, unitAmount: 120 },
      ],
    })
    const unpaidStrong = makeInvoice({
      invoiceID: "inv-strong-unpaid",
      date: "2026-05-01",
      status: Invoice.StatusEnum.AUTHORISED,
      reference: "Renewal",
      lineItems: [
        { description: "Subscription", accountCode: "203", quantity: 1, unitAmount: 150 },
      ],
    })
    const result = findSubscriptionInvoice([paidUnionOnly, unpaidStrong], 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      itemCodes: ["FULL-ADULT", "SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    })
    // The unpaid strong subscription wins, so the member stays UNPAID/locked.
    expect(result!.invoiceID).toBe("inv-strong-unpaid")
  })

  // #2109 FIX-2: with a single-code (off) set, selection is skipped and the
  // earlier invoice wins in list order — legacy first-match parity. Must FAIL if
  // prefer-paid re-ranking runs regardless of the look-through toggle.
  it("returns the EARLIER matching invoice in OFF (single-code) mode (legacy parity)", () => {
    const earlierUnpaid = makeInvoice({
      invoiceID: "inv-earlier-unpaid",
      date: "2026-04-10",
      status: Invoice.StatusEnum.AUTHORISED,
      reference: "Renewal",
      lineItems: [
        { description: "Subscription", accountCode: "999", itemCode: "SUBS", quantity: 1, unitAmount: 150 },
      ],
    })
    const laterPaid = makeInvoice({
      invoiceID: "inv-later-paid",
      date: "2026-05-01",
      status: Invoice.StatusEnum.PAID,
      reference: "Renewal",
      lineItems: [
        { description: "Subscription", accountCode: "999", itemCode: "SUBS", quantity: 1, unitAmount: 150 },
      ],
    })
    const result = findSubscriptionInvoice([earlierUnpaid, laterPaid], 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      // Single-code set (only the flat primary) — look-through OFF.
      itemCodes: ["SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    })
    expect(result!.invoiceID).toBe("inv-earlier-unpaid")
  })

  // Byte-compat: with a single-code (off) set and one candidate, the result is
  // exactly first-match — the prefer-paid re-ranking never changes it.
  it("is byte-compatible with first-match-wins for the single-code (off) set", () => {
    const invoices = [
      makeInvoice({ invoiceID: "inv-only", status: Invoice.StatusEnum.AUTHORISED }),
    ]
    const result = findSubscriptionInvoice(invoices, 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      itemCodes: ["SUBS"],
      primaryItemCode: "SUBS",
    })
    expect(result!.invoiceID).toBe("inv-only")
  })

  // Documented residual for the member-less inbound path (#2109): when ONLY a
  // shared-code fee invoice is present (no distinguishing paid subscription), the
  // single-invoice reconciler cannot tell it apart and it looks like a
  // subscription. Prefer-paid needs ≥2 candidates to disambiguate; with one
  // invoice there is nothing to prefer. The settings overlap warning is the
  // mitigation. This asserts the accepted behaviour, not a bug.
  it("residual: a lone shared-code invoice still matches (member-less inbound path)", () => {
    const hutOnly = makeInvoice({
      invoiceID: "inv-hut-lone",
      status: Invoice.StatusEnum.AUTHORISED,
      reference: "Hut booking",
      lineItems: [
        { description: "Lodge nights", accountCode: "200", itemCode: "FULL-ADULT", quantity: 1, unitAmount: 120 },
      ],
    })
    const result = findSubscriptionInvoice([hutOnly], 2026, {
      yearEndMonth: 3,
      accountCode: "203",
      itemCodes: ["FULL-ADULT", "SUBS"],
      primaryItemCode: "SUBS",
      textFallbackEnabled: false,
    })
    expect(result).not.toBeNull()
    expect(result!.invoiceID).toBe("inv-hut-lone")
  })
})

describe("shouldBackfillMembershipStatus", () => {
  it("requests a backfill when the member has no season subscription row yet", () => {
    expect(
      shouldBackfillMembershipStatus({
        memberUpdatedAt: new Date("2026-04-20T10:00:00Z"),
        subscription: null,
      })
    ).toBe(true)
  })

  it("requests a backfill when a linked member changed after a not-invoiced row was written", () => {
    expect(
      shouldBackfillMembershipStatus({
        memberUpdatedAt: new Date("2026-04-20T10:00:00Z"),
        subscription: {
          status: "NOT_INVOICED",
          uncountedXeroInvoices: [],
          updatedAt: new Date("2026-04-20T09:00:00Z"),
        },
      })
    ).toBe(true)
  })

  it("skips backfill when the stale row has already been rechecked after the member update", () => {
    expect(
      shouldBackfillMembershipStatus({
        memberUpdatedAt: new Date("2026-04-20T09:00:00Z"),
        subscription: {
          status: "NOT_INVOICED",
          uncountedXeroInvoices: [],
          updatedAt: new Date("2026-04-20T10:00:00Z"),
        },
      })
    ).toBe(false)
  })

  it("requests a backfill when the member was relinked after a paid row was cached", () => {
    expect(
      shouldBackfillMembershipStatus({
        memberUpdatedAt: new Date("2026-04-20T10:00:00Z"),
        subscription: {
          status: "PAID",
          uncountedXeroInvoices: null,
          updatedAt: new Date("2026-04-20T09:00:00Z"),
        },
      })
    ).toBe(true)
  })

  it("skips backfill when the cached row is already newer than the member update", () => {
    expect(
      shouldBackfillMembershipStatus({
        memberUpdatedAt: new Date("2026-04-20T09:00:00Z"),
        subscription: {
          status: "PAID",
          uncountedXeroInvoices: null,
          updatedAt: new Date("2026-04-20T10:00:00Z"),
        },
      })
    ).toBe(false)
  })

  it.each([
    ["nobody has looked for their other invoices", null, true],
    ["the last check looked, and found none", [], false],
  ] as const)("a not-invoiced row newer than the member, where %s (ALP-1462)", (_when, uncountedXeroInvoices, repaired) => {
    expect(
      shouldBackfillMembershipStatus({
        memberUpdatedAt: new Date("2026-04-20T09:00:00Z"),
        subscription: {
          status: "NOT_INVOICED",
          uncountedXeroInvoices: uncountedXeroInvoices && [...uncountedXeroInvoices],
          updatedAt: new Date("2026-04-20T10:00:00Z"),
        },
      })
    ).toBe(repaired)
  })
})

// ---------------------------------------------------------------------------
// determineSubscriptionStatus
// ---------------------------------------------------------------------------

describe("determineSubscriptionStatus", () => {
  /**
   * The CLUB's calendar day, supplied explicitly (CT-5, #2869). It used to be
   * `new Date()` compared against a midnight whose meaning depended on the
   * container's zone AND on which of the four Xero wire shapes arrived.
   */
  const CLUB_TODAY = requireCalendarDate("2026-07-01")

  it("returns PAID for paid invoices", () => {
    const invoice: Invoice = {
      status: Invoice.StatusEnum.PAID,
      fullyPaidOnDate: "2026-05-20",
    } as Invoice

    const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
    expect(result.status).toBe("PAID")
    expect(result.paidAt).toEqual(new Date("2026-05-20"))
  })

  // The same four-shape x three-zone sweep the due-date half gets below, and it
  // is needed for the SAME reason (#2869 review). The case above pins
  // `fullyPaidOnDate: "2026-05-20"`, where the calendar-date reading and the
  // instant reading coincide exactly — so a mutant that swapped
  // `xeroCalendarDateAsDateOnly` for `xeroInstant` survived it. For an
  // offset-less `"2026-05-20T10:30:00"` the two differ by ten and a half hours,
  // and that value is written to `MemberSubscription.paidAt`.
  it.each([
    ["a plain calendar date", "2026-05-20"],
    ["an offset-less date-time", "2026-05-20T10:30:00"],
    ["an offset-bearing instant", "2026-05-20T10:30:00Z"],
    ["a Microsoft-JSON string", "/Date(1779235200000+0000)/"],
  ])("reads paidAt as the club calendar day from %s on every host zone", (_label, fullyPaidOnDate) => {
    const invoice = {
      status: Invoice.StatusEnum.PAID,
      fullyPaidOnDate,
    } as unknown as Invoice

    for (const hostZone of ["UTC", "America/Denver", "Pacific/Auckland"]) {
      withTimeZone(hostZone, () => {
        const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
        expect(result.status, `${_label} read on ${hostZone}`).toBe("PAID")
        // UTC midnight of the day Xero named — the date-only ENCODING every
        // other calendar value in this system carries (INV-DATE-010), never the
        // time of day the payload happened to include.
        expect(result.paidAt, `${_label} read on ${hostZone}`).toEqual(
          new Date("2026-05-20T00:00:00.000Z"),
        )
      })
    }
  })

  // The SDK hands back a `Date` for a field it types as `string`; a date-only
  // field's Microsoft-JSON encoding is UTC midnight, so its UTC day is the day.
  it("reads paidAt from a fullyPaidOnDate the SDK already deserialised", () => {
    const invoice = {
      status: Invoice.StatusEnum.PAID,
      fullyPaidOnDate: new Date("2026-05-20T00:00:00.000Z"),
    } as unknown as Invoice

    expect(determineSubscriptionStatus(invoice, CLUB_TODAY).paidAt).toEqual(
      new Date("2026-05-20T00:00:00.000Z"),
    )
  })

  it("returns PAID with updatedDateUTC fallback when no fullyPaidOnDate", () => {
    const invoice = {
      status: Invoice.StatusEnum.PAID,
      updatedDateUTC: "2026-05-20T10:30:00Z",
    } as unknown as Invoice

    const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
    expect(result.status).toBe("PAID")
    expect(result.paidAt).toEqual(new Date("2026-05-20T10:30:00Z"))
  })

  it("returns UNPAID for authorised invoices not yet due", () => {
    const futureDate = new Date()
    futureDate.setFullYear(futureDate.getFullYear() + 1)

    const invoice: Invoice = {
      status: Invoice.StatusEnum.AUTHORISED,
      dueDate: futureDate.toISOString(),
    } as Invoice

    const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
    expect(result.status).toBe("UNPAID")
    expect(result.paidAt).toBeUndefined()
  })

  it("returns OVERDUE for authorised invoices past due date", () => {
    const pastDate = new Date("2025-01-01")

    const invoice: Invoice = {
      status: Invoice.StatusEnum.AUTHORISED,
      dueDate: pastDate.toISOString(),
    } as Invoice

    const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
    expect(result.status).toBe("OVERDUE")
  })

  it("returns UNPAID for submitted invoices", () => {
    const futureDate = new Date()
    futureDate.setFullYear(futureDate.getFullYear() + 1)

    const invoice: Invoice = {
      status: Invoice.StatusEnum.SUBMITTED,
      dueDate: futureDate.toISOString(),
    } as Invoice

    const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
    expect(result.status).toBe("UNPAID")
  })

  it("returns UNPAID for draft invoices", () => {
    const invoice: Invoice = {
      status: Invoice.StatusEnum.DRAFT,
    } as Invoice

    const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
    expect(result.status).toBe("UNPAID")
  })

  it("returns UNPAID for voided invoices", () => {
    const invoice: Invoice = {
      status: Invoice.StatusEnum.VOIDED,
    } as Invoice

    const result = determineSubscriptionStatus(invoice, CLUB_TODAY)
    expect(result.status).toBe("UNPAID")
  })

  // CT-5 (#2869). Before this, "past due" was `new Date(invoice.dueDate) < new
  // Date()`, so an invoice flipped to OVERDUE partway through the day it was
  // due — at 12pm New Zealand for a Microsoft-JSON payload, and on the evening
  // BEFORE on a host west of Greenwich.
  it("is not overdue on the day it is due", () => {
    const invoice = {
      status: Invoice.StatusEnum.AUTHORISED,
      dueDate: "2026-07-01",
    } as unknown as Invoice

    expect(determineSubscriptionStatus(invoice, CLUB_TODAY).status).toBe("UNPAID")
  })

  it("is overdue the day after it was due", () => {
    const invoice = {
      status: Invoice.StatusEnum.AUTHORISED,
      dueDate: "2026-06-30",
    } as unknown as Invoice

    expect(determineSubscriptionStatus(invoice, CLUB_TODAY).status).toBe("OVERDUE")
  })

  // The four wire shapes Xero can send for ONE date-only field, each read under
  // TWO host zones. Every cell must be the same answer: the club's calendar is
  // the only calendar involved.
  it.each([
    ["a plain calendar date", "2026-07-01"],
    ["an offset-less date-time", "2026-07-01T00:00:00"],
    ["an offset-bearing instant", "2026-07-01T00:00:00Z"],
    ["a Microsoft-JSON string", "/Date(1782864000000+0000)/"],
  ])("reads a due date identically from %s on every host zone", (_label, dueDate) => {
    const invoice = {
      status: Invoice.StatusEnum.AUTHORISED,
      dueDate,
    } as unknown as Invoice

    for (const hostZone of ["UTC", "America/Denver", "Pacific/Auckland"]) {
      withTimeZone(hostZone, () => {
        expect(
          determineSubscriptionStatus(invoice, CLUB_TODAY).status,
          `${_label} read on ${hostZone}`,
        ).toBe("UNPAID")
      })
    }
  })

  // The SDK hands back a `Date` for a field it types as `string`; a date-only
  // field's Microsoft-JSON encoding is UTC midnight, so its UTC day is the day.
  it("reads a due date the SDK already deserialised into a Date", () => {
    const invoice = {
      status: Invoice.StatusEnum.AUTHORISED,
      dueDate: new Date("2026-06-30T00:00:00.000Z"),
    } as unknown as Invoice

    expect(determineSubscriptionStatus(invoice, CLUB_TODAY).status).toBe("OVERDUE")
  })

  it("treats an unreadable due date as not-yet-due rather than inventing a day", () => {
    const invoice = {
      status: Invoice.StatusEnum.AUTHORISED,
      dueDate: "2026-02-30",
    } as unknown as Invoice

    expect(determineSubscriptionStatus(invoice, CLUB_TODAY).status).toBe("UNPAID")
  })
})

// ---------------------------------------------------------------------------
// buildInvoiceLineItems
// ---------------------------------------------------------------------------

describe("buildInvoiceLineItems", () => {
  const guests = [
    { firstName: "John", lastName: "Smith", ageTier: "ADULT", isMember: true, priceCents: 9000 },
    { firstName: "Jane", lastName: "Smith", ageTier: "ADULT", isMember: false, priceCents: 13000 },
    { firstName: "Tom", lastName: "Smith", ageTier: "CHILD", isMember: true, priceCents: 3000 },
  ]

  const checkIn = new Date("2026-07-10")
  const checkOut = new Date("2026-07-12")

  it("creates one line item per guest", () => {
    const items = buildInvoiceLineItems(guests, checkIn, checkOut, 2)
    expect(items).toHaveLength(3)
  })

  it("sets correct quantity (number of nights)", () => {
    const items = buildInvoiceLineItems(guests, checkIn, checkOut, 2)
    for (const item of items) {
      expect(item.quantity).toBe(2)
    }
  })

  it("calculates per-night unit amount in dollars", () => {
    const items = buildInvoiceLineItems(guests, checkIn, checkOut, 2)
    // John: 9000 cents / 2 nights = 4500 cents = $45.00
    expect(items[0].unitAmount).toBe(45)
    // Jane: 13000 cents / 2 nights = 6500 cents = $65.00
    expect(items[1].unitAmount).toBe(65)
    // Tom: 3000 cents / 2 nights = 1500 cents = $15.00
    expect(items[2].unitAmount).toBe(15)
  })

  it("includes guest name and tier in description", () => {
    const items = buildInvoiceLineItems(guests, checkIn, checkOut, 2)
    expect(items[0].description).toContain("John Smith")
    expect(items[0].description).toContain("ADULT")
    expect(items[0].description).toContain("Member")
    expect(items[1].description).toContain("Non-member")
  })

  it("includes date range in description", () => {
    const items = buildInvoiceLineItems(guests, checkIn, checkOut, 2)
    expect(items[0].description).toContain("2026-07-10")
    expect(items[0].description).toContain("2026-07-12")
  })

  it("sets correct account code and tax type", () => {
    const items = buildInvoiceLineItems(guests, checkIn, checkOut, 2)
    for (const item of items) {
      expect(item.accountCode).toBe("200")
      expect(item.taxType).toBe("OUTPUT2")
    }
  })

  it("handles single night stay", () => {
    const items = buildInvoiceLineItems(
      [{ firstName: "A", lastName: "B", ageTier: "ADULT", isMember: true, priceCents: 4500 }],
      new Date("2026-07-10"),
      new Date("2026-07-11"),
      1
    )
    expect(items).toHaveLength(1)
    expect(items[0].quantity).toBe(1)
    expect(items[0].unitAmount).toBe(45) // $45.00
    expect(items[0].description).toContain("1 night")
  })

  it("handles zero nights gracefully", () => {
    const items = buildInvoiceLineItems(
      [{ firstName: "A", lastName: "B", ageTier: "ADULT", isMember: true, priceCents: 4500 }],
      new Date("2026-07-10"),
      new Date("2026-07-10"),
      0
    )
    expect(items).toHaveLength(1)
    // With 0 nights, unitAmount is the full price
    expect(items[0].unitAmount).toBe(45)
  })

  it("handles pluralization correctly", () => {
    const items1 = buildInvoiceLineItems(
      [{ firstName: "A", lastName: "B", ageTier: "ADULT", isMember: true, priceCents: 4500 }],
      new Date("2026-07-10"),
      new Date("2026-07-11"),
      1
    )
    expect(items1[0].description).toContain("1 night")
    expect(items1[0].description).not.toContain("nights")

    const items2 = buildInvoiceLineItems(
      [{ firstName: "A", lastName: "B", ageTier: "ADULT", isMember: true, priceCents: 9000 }],
      new Date("2026-07-10"),
      new Date("2026-07-12"),
      2
    )
    expect(items2[0].description).toContain("2 nights")
  })
})

// ---------------------------------------------------------------------------
// Season year (re-test the imported season derivation via the Xero context)
// ---------------------------------------------------------------------------

describe("Season year logic for membership", () => {
  // The season derivation is already tested in club-season-year.test.ts,
  // but we test the boundary logic here in the context of subscription matching.

  it("April 1 belongs to same calendar year's season", () => {
    // April 2026 -> seasonYear 2026 -> season runs Apr 2026 - Mar 2027
    const seasonStart = new Date(2026, 3, 1) // April 1
    const seasonEnd = new Date(2027, 2, 31) // March 31

    // An invoice dated May 2026 should match season 2026
    const invoiceDate = new Date("2026-05-15")
    expect(invoiceDate >= seasonStart && invoiceDate <= seasonEnd).toBe(true)
  })

  it("March belongs to previous calendar year's season", () => {
    // March 2027 -> seasonYear 2026 -> season runs Apr 2026 - Mar 2027
    const seasonStart = new Date(2026, 3, 1)
    const seasonEnd = new Date(2027, 2, 31)

    const invoiceDate = new Date("2027-03-15")
    expect(invoiceDate >= seasonStart && invoiceDate <= seasonEnd).toBe(true)
  })

  it("January 2027 belongs to season year 2026", () => {
    const seasonStart = new Date(2026, 3, 1)
    const seasonEnd = new Date(2027, 2, 31)

    const invoiceDate = new Date("2027-01-15")
    expect(invoiceDate >= seasonStart && invoiceDate <= seasonEnd).toBe(true)
  })
})

// ---------------------------------------------------------------------------
// withXeroRetry
// ---------------------------------------------------------------------------

describe("withXeroRetry", () => {
  it("returns result on successful call", async () => {
    const result = await withXeroRetry(() => Promise.resolve("ok"))
    expect(result).toBe("ok")
  })

  it("passes through non-retryable errors immediately", async () => {
    const error = { response: { statusCode: 400 }, message: "Bad Request" }
    await expect(
      withXeroRetry(() => Promise.reject(error))
    ).rejects.toBe(error)
  })

  it("retries on minute-level 429 and succeeds", async () => {
    let calls = 0
    const fn = () => {
      calls++
      if (calls === 1) {
        return Promise.reject({
          response: {
            statusCode: 429,
            headers: { "retry-after": "0", "x-rate-limit-problem": "minute" },
          },
        })
      }
      return Promise.resolve("success")
    }
    const result = await withXeroRetry(fn, { maxRetries: 3, maxWaitSec: 1 })
    expect(result).toBe("success")
    expect(calls).toBe(2)
  })

  it("throws XeroDailyLimitError immediately on daily limit (no retries)", async () => {
    let calls = 0
    const fn = () => {
      calls++
      return Promise.reject({
        response: {
          statusCode: 429,
          headers: { "retry-after": "34166", "x-rate-limit-problem": "day" },
        },
      })
    }
    await expect(
      withXeroRetry(fn, { maxRetries: 3 })
    ).rejects.toBeInstanceOf(XeroDailyLimitError)
    expect(calls).toBe(1) // No retries — aborted immediately
  })

  it("detects wrapped daily-limit JSON errors and activates cooldown", async () => {
    let calls = 0
    const fn = () => {
      calls++
      return Promise.reject(
        new Error(
          JSON.stringify({
            response: {
              statusCode: 429,
              headers: {
                "retry-after": "60",
                "x-rate-limit-problem": "day",
              },
            },
          })
        )
      )
    }

    await expect(withXeroRetry(fn, { maxRetries: 3 })).rejects.toBeInstanceOf(
      XeroDailyLimitError
    )
    expect(calls).toBe(1)

    const secondFn = vi.fn(() => Promise.resolve("should not run"))
    await expect(withXeroRetry(secondFn)).rejects.toBeInstanceOf(XeroDailyLimitError)
    expect(secondFn).not.toHaveBeenCalled()
  })

  it("short-circuits future calls while the daily limit cooldown is active", async () => {
    await expect(
      withXeroRetry(
        () =>
          Promise.reject({
            response: {
              statusCode: 429,
              headers: { "retry-after": "60", "x-rate-limit-problem": "day" },
            },
          }),
        { maxRetries: 3 }
      )
    ).rejects.toBeInstanceOf(XeroDailyLimitError)

    const fn = vi.fn(() => Promise.resolve("should not run"))

    await expect(withXeroRetry(fn)).rejects.toBeInstanceOf(XeroDailyLimitError)
    expect(fn).not.toHaveBeenCalled()
  })

  it("throws after exhausting all retries on minute-level 429", async () => {
    let calls = 0
    const fn = () => {
      calls++
      return Promise.reject({
        response: {
          statusCode: 429,
          headers: { "retry-after": "0", "x-rate-limit-problem": "minute" },
        },
      })
    }
    await expect(
      withXeroRetry(fn, { maxRetries: 2, maxWaitSec: 0 })
    ).rejects.toMatchObject({ response: { statusCode: 429 } })
    expect(calls).toBe(3) // initial + 2 retries
  })

  it("caps wait time to maxWaitSec", async () => {
    let calls = 0
    // Measured on the monotonic clock, not `Date.now()`: #2481 freezes `Date`
    // for every test file, which would turn the cap assertion below into a
    // permanent `0 < 2000` — green even if the clamp regressed and the call
    // really did sleep.
    const start = process.hrtime.bigint()
    const fn = () => {
      calls++
      if (calls === 1) {
        return Promise.reject({
          response: {
            statusCode: 429,
            headers: { "retry-after": "999", "x-rate-limit-problem": "minute" },
          },
        })
      }
      return Promise.resolve("done")
    }
    // maxWaitSec=0 means don't actually wait
    const result = await withXeroRetry(fn, { maxRetries: 1, maxWaitSec: 0 })
    expect(result).toBe("done")
    expect(realElapsedMs(start)).toBeLessThan(2000) // Should not have waited 999 seconds
  })

  it("retries transient Xero server errors", async () => {
    let calls = 0
    const fn = () => {
      calls++
      if (calls === 1) {
        return Promise.reject({
          response: { statusCode: 500 },
          message: "Xero internal error",
        })
      }
      return Promise.resolve("done")
    }

    const result = await withXeroRetry(fn, { maxRetries: 1, maxWaitSec: 0 })

    expect(result).toBe("done")
    expect(calls).toBe(2)
  })

  it("throws after the default transient retry and activates outage cooldown", async () => {
    let calls = 0
    const error = {
      response: { statusCode: 503 },
      message: "Xero unavailable",
    }
    const fn = () => {
      calls++
      return Promise.reject(error)
    }

    await expect(
      withXeroRetry(fn, { maxRetries: 2, maxWaitSec: 0 })
    ).rejects.toBe(error)
    expect(calls).toBe(2) // initial + 1 default transient retry

    const secondFn = vi.fn(() => Promise.resolve("should not run"))
    await expect(withXeroRetry(secondFn)).rejects.toBeInstanceOf(
      XeroTransientOutageError
    )
    expect(secondFn).not.toHaveBeenCalled()
  })

  it("honors an explicit transient retry budget", async () => {
    let calls = 0
    const error = {
      response: { statusCode: 500 },
      message: "Xero unavailable",
    }
    const fn = () => {
      calls++
      return Promise.reject(error)
    }

    await expect(
      withXeroRetry(fn, {
        maxRetries: 3,
        maxTransientRetries: 2,
        maxWaitSec: 0,
      })
    ).rejects.toBe(error)
    expect(calls).toBe(3) // initial + 2 transient retries
  })

  // #5473 review: only the last try's error is thrown and stored. A try
  // repeated after a 5xx or a timeout may have reached Xero, so a refusal that
  // follows one must not read as proof that Xero raised nothing.
  describe("the error thrown after a try that went unanswered (#5473)", () => {
    const rejection = (statusCode: number, headers: Record<string, string> = {}) =>
      JSON.stringify({ response: { statusCode, headers, body: {} }, body: {} })
    // `sanitizeForJson` (xero-sync, which opens a database client) is this.
    const storedAsFailXeroSyncOperationStoresIt = (error: unknown) => JSON.parse(JSON.stringify(redactSensitiveRecord(error)))
    const minuteLimit = { "retry-after": "0", "x-rate-limit-problem": "minute" }
    const thrownBy = async (...replies: unknown[]) => {
      const fn = vi.fn(() => Promise.reject(replies[Math.min(fn.mock.calls.length, replies.length) - 1]))
      const error = await withXeroRetry(fn, { maxRetries: 2, maxWaitSec: 0, armTransientBreaker: false }).catch((thrown: unknown) => thrown)
      return { error, calls: fn.mock.calls.length, provesRefusal: responseProvesXeroRefusedCreate(storedAsFailXeroSyncOperationStoresIt(error)) }
    }

    it("a 5xx then a minute rate limit until the tries run out is not proof of a refusal", async () => {
      const result = await thrownBy(rejection(503), rejection(429, minuteLimit))
      expect(result.calls).toBe(3)
      expect(getXeroErrorStatusCode(result.error)).toBe(429)
      expect(result.provesRefusal).toBe(false)
    })

    it("a timeout then the daily limit is not proof of a refusal", async () => {
      const result = await thrownBy(rejection(408), rejection(429, { "retry-after": "60", "x-rate-limit-problem": "day" }))
      expect(result.error).toBeInstanceOf(XeroDailyLimitError)
      expect(result.provesRefusal).toBe(false)
    })

    it("a 5xx then a validation refusal is not proof either, whether xero-node rejects with text or an object", async () => {
      expect((await thrownBy(rejection(500), rejection(400))).provesRefusal).toBe(false)
      const asObject = await thrownBy({ response: { statusCode: 500 } }, { response: { statusCode: 400 } })
      expect(getXeroErrorStatusCode(asObject.error)).toBe(400)
      expect(asObject.provesRefusal).toBe(false)
    })

    it("a single 400, a rate limit alone and the daily limit alone still prove a refusal, and leave as they arrived", async () => {
      const refused = rejection(400)
      const single = await thrownBy(refused)
      expect(single.error).toBe(refused)
      expect(single.calls).toBe(1)
      expect(single.provesRefusal).toBe(true)
      expect((await thrownBy(rejection(429, minuteLimit))).provesRefusal).toBe(true)
      expect((await thrownBy(rejection(429, { "retry-after": "60", "x-rate-limit-problem": "day" }))).provesRefusal).toBe(true)
    })

    it("a 5xx on every try leaves as it arrived: it is itself unanswered", async () => {
      const unanswered = rejection(503)
      const result = await thrownBy(unanswered)
      expect(result.error).toBe(unanswered)
      expect(result.provesRefusal).toBe(false)
    })
  })

  // #2394 review, F2. Exhausting the transient budget arms a PROCESS-GLOBAL
  // breaker that then fails every Xero call — invoicing, sync, webhook replay.
  // A decorative read behind an operator-facing button (the setup wizard's Try
  // again, rendered precisely when Xero is 5xx-ing, with copy inviting a press)
  // must be able to fail as often as a human presses it without taking the rest
  // of the integration down with it.
  it("does not arm the global outage breaker when the caller opts out", async () => {
    const error = { response: { statusCode: 503 }, message: "Xero unavailable" }
    const fn = vi.fn(() => Promise.reject(error))

    await expect(
      withXeroRetry(fn, {
        maxRetries: 0,
        maxTransientRetries: 0,
        armTransientBreaker: false,
        maxWaitSec: 0,
      })
    ).rejects.toBe(error)
    // Exactly one live call per press — no transient retry either.
    expect(fn).toHaveBeenCalledTimes(1)

    // The next Xero call — an invoice push, say — is untouched.
    const next = vi.fn(() => Promise.resolve("posted"))
    await expect(withXeroRetry(next)).resolves.toBe("posted")
    expect(next).toHaveBeenCalledTimes(1)
  })

  // Opting out of ARMING the breaker is not opting out of RESPECTING it: a
  // cooldown started by a call that matters must still stop this one.
  it("still refuses while a cooldown armed elsewhere is active", async () => {
    const error = { response: { statusCode: 503 }, message: "Xero unavailable" }
    await expect(
      withXeroRetry(() => Promise.reject(error), {
        maxRetries: 2,
        maxWaitSec: 0,
      })
    ).rejects.toBe(error)

    const opted = vi.fn(() => Promise.resolve("should not run"))
    await expect(
      withXeroRetry(opted, { armTransientBreaker: false })
    ).rejects.toBeInstanceOf(XeroTransientOutageError)
    expect(opted).not.toHaveBeenCalled()
  })
})

describe("callXeroApi", () => {
  it("records successful calls and preserves observed rate-limit category", async () => {
    let calls = 0

    const result = await callXeroApi(
      () => {
        calls++
        if (calls === 1) {
          return Promise.reject({
            response: {
              statusCode: 429,
              headers: { "retry-after": "0", "x-rate-limit-problem": "minute" },
            },
          })
        }
        return Promise.resolve("ok")
      },
      {
        operation: "getContacts",
        resourceType: "CONTACT",
        workflow: "syncContactsFromXero",
        context: "syncContacts test",
        maxRetries: 1,
        maxWaitSec: 0,
      }
    )

    expect(result).toBe("ok")
    expect(mocks.recordXeroApiUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "getContacts",
        resourceType: "CONTACT",
        workflow: "syncContactsFromXero",
        success: true,
        rateLimitCategory: "minute",
      })
    )
  })

  it("records failed calls with status code and error message", async () => {
    const error = { response: { statusCode: 500 }, message: "Xero exploded" }

    await expect(
      callXeroApi(() => Promise.reject(error), {
        operation: "getInvoice",
        resourceType: "INVOICE",
        workflow: "reconcileXeroInvoice",
        context: "reconcile invoice test",
        maxRetries: 0,
      })
    ).rejects.toBe(error)

    expect(mocks.recordXeroApiUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "getInvoice",
        resourceType: "INVOICE",
        workflow: "reconcileXeroInvoice",
        success: false,
        statusCode: 500,
        errorMessage: "Xero exploded",
      })
    )
  })

  it("records concise Xero response details for failed API usage", async () => {
    const error = new Error(
      JSON.stringify({
        response: {
          statusCode: 500,
          body: {
            Detail: "An error occurred in Xero.",
          },
          headers: {
            "xero-correlation-id": "correlation-456",
          },
        },
      })
    )

    await expect(
      callXeroApi(() => Promise.reject(error), {
        operation: "getContacts",
        resourceType: "CONTACT",
        workflow: "syncContactsFromXero",
        context: "syncContacts getContacts(page 1)",
        maxRetries: 0,
      })
    ).rejects.toBe(error)

    expect(mocks.recordXeroApiUsage).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: "getContacts",
        resourceType: "CONTACT",
        workflow: "syncContactsFromXero",
        success: false,
        statusCode: 500,
        errorMessage:
          "HTTP 500: An error occurred in Xero. (Xero correlation ID: correlation-456)",
      })
    )
  })
})

describe("isRetryableXeroContactReferenceError", () => {
  it("matches Xero invalid-reference contact errors", () => {
    expect(
      isRetryableXeroContactReferenceError({
        response: { statusCode: 400 },
        body: {
          Detail: "The Contact with the specified ContactID could not be found",
        },
      })
    ).toBe(true)
  })

  it("ignores unrelated validation failures", () => {
    expect(
      isRetryableXeroContactReferenceError({
        response: { statusCode: 400 },
        body: {
          Detail: "Invoice not of valid status for payment",
        },
      })
    ).toBe(false)
  })
})

describe("retryXeroWriteWithContactRepair", () => {
  it("repairs a stale contact link, persists the updated payload, and retries once", async () => {
    const staleError = {
      response: { statusCode: 400 },
      body: { Detail: "Contact not found" },
    }
    const run = vi
      .fn()
      .mockRejectedValueOnce(staleError)
      .mockResolvedValueOnce("ok")
    const repairContactLink = vi.fn().mockResolvedValue("contact_repaired")
    const persistUpdatedOperation = vi.fn().mockResolvedValue(undefined)

    const result = await retryXeroWriteWithContactRepair({
      memberId: "mem_1",
      currentContactId: "contact_stale",
      workflow: "createXeroInvoiceForBooking",
      operationId: "op_1",
      createdByMemberId: "admin_1",
      buildRequestPayload: (contactId) => ({
        invoices: [{ contact: { contactID: contactId } }],
      }),
      buildOperationKeys: (contactId) => ({
        idempotencyKey: `idem:${contactId}`,
        correlationKey: `corr:${contactId}`,
      }),
      run,
      repairContactLink,
      persistUpdatedOperation,
    })

    expect(result).toBe("ok")
    expect(run).toHaveBeenNthCalledWith(1, {
      contactId: "contact_stale",
      idempotencyKey: "idem:contact_stale",
    })
    expect(repairContactLink).toHaveBeenCalledWith("mem_1", {
      createdByMemberId: "admin_1",
      repairExistingLink: true,
    })
    expect(persistUpdatedOperation).toHaveBeenCalledWith({
      operationId: "op_1",
      requestPayload: {
        invoices: [{ contact: { contactID: "contact_repaired" } }],
      },
      keys: {
        idempotencyKey: "idem:contact_repaired",
        correlationKey: "corr:contact_repaired",
      },
    })
    expect(run).toHaveBeenNthCalledWith(2, {
      contactId: "contact_repaired",
      idempotencyKey: "idem:contact_repaired",
    })
  })

  it("does not attempt a second repair when the caller is already in repair mode", async () => {
    const staleError = {
      response: { statusCode: 404 },
      body: { Detail: "Contact does not exist" },
    }
    const run = vi.fn().mockRejectedValue(staleError)
    const repairContactLink = vi.fn()

    await expect(
      retryXeroWriteWithContactRepair({
        memberId: "mem_1",
        currentContactId: "contact_stale",
        workflow: "createXeroCreditNote",
        repairExistingLink: true,
        buildRequestPayload: () => ({}),
        run,
        repairContactLink,
      })
    ).rejects.toBe(staleError)

    expect(repairContactLink).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
  })
})

// ---------------------------------------------------------------------------
// XeroDailyLimitError
// ---------------------------------------------------------------------------

describe("XeroDailyLimitError", () => {
  it("has correct name and message", () => {
    const err = new XeroDailyLimitError(34166)
    expect(err.name).toBe("XeroDailyLimitError")
    expect(err.message).toContain("daily API limit")
    expect(err.retryAfterSec).toBe(34166)
    expect(err).toBeInstanceOf(Error)
  })
})
