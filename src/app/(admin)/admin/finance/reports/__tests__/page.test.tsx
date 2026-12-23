// @vitest-environment jsdom

import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  ClubFormatTestProvider,
  CLUB_TIME_TEST_ZONE,
} from "@/lib/__tests__/support/club-time-render";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/dynamic", () => ({
  default: () => () => null,
}));

vi.mock("@/components/club-identity-provider", () => ({
  // The real identity always carries a short name; the CSV filename is built from it (#4932).
  useClubIdentity: () => ({ name: "Test Club", shortName: "Mt Hutt SC", bookingsName: "Bookings" }),
}));

let lodgeOptions: {
  lodges: Array<{ id: string; name: string }>;
  loading: boolean;
  failed?: boolean;
  forbidden?: boolean;
};
vi.mock("@/components/lodge-select", () => ({
  useLodgeOptions: () => lodgeOptions,
}));

beforeEach(() => {
  lodgeOptions = {
    lodges: [
      { id: "lodge-1", name: "Lodge One" },
      { id: "lodge-2", name: "Lodge Two" },
    ],
    loading: false,
    failed: false,
    forbidden: false,
  };
});

import ReportsPage from "@/app/(admin)/admin/finance/reports/page";
import { CREDITS_OWED_LABEL, REFUNDS_OWED_LABEL } from "@/lib/refunds-and-credits-owed-shared";
import type { ReactNode } from "react";
import { ClubTimeProvider } from "@/components/club-time-provider";
import { ENVIRONMENT_CLUB_ZONE } from "@/lib/__tests__/helpers/environment-club-zone";
import { getReportsDatasetDefaults } from "@/lib/admin-dataset-reset-state";
import { chooseDivergentClubZone } from "@/lib/__tests__/helpers/club-time-zone";
import {
  itKeepsAWordedForbiddenLoad,
  itShowsEveryRefusal,
  itWordsABareForbiddenLoad,
} from "@/lib/__tests__/support/failed-write-cases";
import { applyTailwindHiddenRule, expectSoundOutline } from "@/lib/__tests__/support/heading-outline";

const EMPTY_REPORT = {
  summary: {
    totalBookings: 0,
    moneyReconciliation: {
      totalBookings: 0,
      byState: { RECONCILED: 0, UNRECONCILED: 0 },
      byReason: {
        NO_SURVIVING_STRANDS: 0,
        STRAND_EVIDENCE_UNREADABLE: 0,
        HEADLINE_TOTAL_MISMATCH: 0,
        PROMO_BUILD_UP_NOT_KNOWN: 0,
        PROMO_BUILD_UP_MISMATCH: 0,
        DISCOUNT_COMPONENT_MISMATCH: 0,
        FINAL_PRICE_RELATION_MISMATCH: 0,
      },
    },
    totalRevenueCents: 0,
    netCollectedCents: 0,
    refundsOwedCents: 0,
    creditsOwedCents: 0,
    additionalLedgerGapCents: 0,
    additionalLedgerGapBookings: 0,
    outstandingAdditionalCents: 0,
    outstandingAdditionalBookings: 0,
    totalGuests: 0,
    avgOccupancyRate: 0,
    memberGuests: 0,
    nonMemberGuests: 0,
  },
  statusBreakdown: {
    pending: 0,
    paymentPending: 0,
    confirmed: 0,
    paid: 0,
    awaitingReview: 0,
    completed: 0,
  },
  memberStats: {
    totalActiveMembers: 0,
    paidMembers: 0,
    unpaidMembers: 0,
    overdueMembers: 0,
    newMembers: 0,
    currentSeasonYear: 2026,
    currentSeasonLabel: "2026",
  },
  occupancy: [],
  revenueGranularity: "monthly",
  revenue: [],
  trends: [],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("ReportsPage quick ranges", () => {
  it("warns when booked revenue includes unreconciled booking money", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ...EMPTY_REPORT,
            summary: {
              ...EMPTY_REPORT.summary,
              totalBookings: 1,
              moneyReconciliation: {
                ...EMPTY_REPORT.summary.moneyReconciliation,
                totalBookings: 1,
                byState: { RECONCILED: 0, UNRECONCILED: 1 },
                byReason: {
                  ...EMPTY_REPORT.summary.moneyReconciliation.byReason,
                  HEADLINE_TOTAL_MISMATCH: 1,
                },
              },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    render(<ReportsPage />);
    const warning = await screen.findByTestId(
      "reports-booking-money-unreconciled",
    );
    expect(warning).toHaveTextContent("1 booking in this report has stored money");
    expect(warning).toHaveClass("reports-print-card", "text-foreground");
    expect(warning).not.toHaveClass("text-danger-11");
  });
  it("wraps the full multi-lodge toolbar without changing its keyboard order", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(JSON.stringify(EMPTY_REPORT), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    );

    render(<ReportsPage />);
    const toolbar = await screen.findByRole("group", {
      name: "Report filters and exports",
    });
    const quickRange = screen.getByRole("combobox", { name: "Quick Range" });
    const from = screen.getByLabelText("From");
    const to = screen.getByLabelText("To");
    const lodge = screen.getByDisplayValue("All lodges");
    const deleted = screen.getByDisplayValue("Hide deleted");
    const reset = screen.getByRole("button", { name: /^Reset\./ });
    const update = screen.getByRole("button", { name: "Update" });
    const csv = await screen.findByRole("button", { name: "CSV" });
    const pdf = screen.getByRole("button", { name: "Download PDF" });

    expect(toolbar).toHaveClass("w-full", "flex-wrap");
    expect(reset).toBeDisabled();

    const controls = Array.from(
      toolbar.querySelectorAll<HTMLElement>("input, select, button"),
    );
    expect(controls.indexOf(quickRange)).toBeLessThan(controls.indexOf(from));
    expect(controls.indexOf(from)).toBeLessThan(controls.indexOf(to));
    expect(controls.indexOf(to)).toBeLessThan(controls.indexOf(lodge));
    expect(controls.indexOf(lodge)).toBeLessThan(controls.indexOf(deleted));
    expect(controls.indexOf(deleted)).toBeLessThan(controls.indexOf(reset));
    expect(controls.indexOf(reset)).toBeLessThan(controls.indexOf(update));
    expect(controls.indexOf(update)).toBeLessThan(controls.indexOf(csv));
    expect(controls.indexOf(csv)).toBeLessThan(controls.indexOf(pdf));
  });

  it("preserves lodge and deleted scope when Next Month changes only the dates", async () => {
    const requests: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        requests.push(String(input));
        return new Response(JSON.stringify(EMPTY_REPORT), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    render(<ReportsPage />);
    await waitFor(() => expect(requests.length).toBeGreaterThan(0));

    fireEvent.change(screen.getByDisplayValue("All lodges"), {
      target: { value: "lodge-2" },
    });
    fireEvent.change(screen.getByDisplayValue("Hide deleted"), {
      target: { value: "include" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Quick Range" }), {
      target: { value: "next_month" },
    });

    // This file used to `vi.mock("@/lib/date-only")` and pin `getTodayDateOnly`
    // to 2026-04-13, which fixed these bounds at May. The CT-4 review read that
    // mock as DEAD — the reports page itself no longer imports `date-only` —
    // but it was not: `DateRangeControls` calls `getDateRangeForPreset(preset)`
    // with no `today`, so the presets reach `getTodayDateOnly()` one module
    // across. What the mock really did was give this file a SECOND "today"
    // disagreeing with the frozen clock every other suite runs on, which is the
    // reading trap the clock convention exists to remove.
    //
    // So the mock is gone and the window is DERIVED from the zone the presets
    // genuinely read — the club zone `render` provides, `CLUB_TIME_TEST_ZONE`
    // (`DateRangeControls` now takes its day from `useClubTime()`, and the
    // environment zone constant was deleted in #3567) — with an independent
    // `Intl` projection rather than through `date-only` itself, which would let
    // the test agree with the code it is checking.
    const [clubYear, clubMonth] = new Intl.DateTimeFormat("en-CA", {
      timeZone: CLUB_TIME_TEST_ZONE,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    })
      .format(new Date())
      .split("-")
      .map(Number);
    const nextYear = clubMonth === 12 ? clubYear + 1 : clubYear;
    const nextMonth = clubMonth === 12 ? 1 : clubMonth + 1;
    const pad = (value: number) => String(value).padStart(2, "0");
    const lastDay = new Date(Date.UTC(nextYear, nextMonth, 0)).getUTCDate();
    const expectedFrom = `${nextYear}-${pad(nextMonth)}-01`;
    const expectedTo = `${nextYear}-${pad(nextMonth)}-${pad(lastDay)}`;

    await waitFor(() => {
      const latest = requests.at(-1);
      expect(latest).toContain(`from=${expectedFrom}`);
      expect(latest).toContain(`to=${expectedTo}`);
      expect(latest).toContain("lodgeId=lodge-2");
      expect(latest).toContain("deleted=include");
    });
  });

  it("renders booked revenue, payment-derived cash, and outstanding additions as distinct figures", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ...EMPTY_REPORT,
            summary: {
              ...EMPTY_REPORT.summary,
              totalBookings: 1,
              totalRevenueCents: 33,
              netCollectedCents: 34,
              outstandingAdditionalCents: 13_500,
              outstandingAdditionalBookings: 1,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    render(<ReportsPage />);
    const bookedRevenueCard = (await screen.findByText("Booked Revenue")).closest(
      ".reports-print-card",
    );
    const collectedCashCard = screen
      .getByText("Net Collected")
      .closest(".reports-print-card");
    const outstandingAdditionsCard = screen
      .getByText("Outstanding Additions")
      .closest(".reports-print-card");
    expect(bookedRevenueCard).toHaveTextContent("$0.33");
    expect(collectedCashCard).toHaveTextContent("$0.34");
    expect(outstandingAdditionsCard).toHaveTextContent("$135.00");
    expect(screen.getByText("Booked Revenue by Month")).toBeVisible();
    expect(screen.getByText(/Price allocated to selected stay nights/)).toBeVisible();
  });

  it("prints the ledger-gap warning's booking count in the club number format (#3637)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ...EMPTY_REPORT,
            summary: {
              ...EMPTY_REPORT.summary,
              netCollectedCents: 7_500,
              additionalLedgerGapCents: 2_100,
              additionalLedgerGapBookings: 1_234,
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );

    render(<ReportsPage />);
    const warning = await screen.findByRole("alert");
    expect(warning).toHaveTextContent(
      "Net Collected may understate by $21.00: 1,234 overlapping bookings record an additional payment",
    );
  });

  it("exports stay-night booked revenue and collected cash with unambiguous CSV labels", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        new Response(
          JSON.stringify({
            ...EMPTY_REPORT,
            summary: {
              ...EMPTY_REPORT.summary,
              totalRevenueCents: 10_000,
              netCollectedCents: 7_500,
              refundsOwedCents: 16_500,
              creditsOwedCents: 8_500,
              additionalLedgerGapCents: 2_100,
              additionalLedgerGapBookings: 1,
              outstandingAdditionalCents: 2_500,
              outstandingAdditionalBookings: 1,
            },
            revenue: [
              {
                periodStart: "2026-04-01",
                periodEnd: "2026-04-30",
                label: "Apr 2026",
                tooltipLabel: "April 2026",
                revenueCents: 10_000,
                bookingCount: 1,
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      ),
    );
    const createObjectUrl = vi.fn<(blob: Blob) => string>(() => "blob:report");
    Object.defineProperty(URL, "createObjectURL", { configurable: true, value: createObjectUrl });
    Object.defineProperty(URL, "revokeObjectURL", { configurable: true, value: vi.fn() });
    // Records the name the browser would save the file under instead of downloading.
    const downloadNames: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
      downloadNames.push(this.download);
    });

    render(<ReportsPage />);
    const warning = await screen.findByRole("alert");
    expect(warning).toHaveTextContent(
      "Net Collected may understate by $21.00",
    );
    expect(warning).toHaveTextContent(
      "Ask a developer to reconcile that payment's ledger before trusting this figure.",
    );
    expect(warning.closest(".reports-print-root")).not.toBeNull();
    const csvButton = await screen.findByRole("button", { name: "CSV" });
    await waitFor(() => expect(csvButton).toBeEnabled());
    fireEvent.click(csvButton);

    // Named from the club's short name, not the reference club's initials (#4932).
    expect(downloadNames).toEqual([expect.stringMatching(/^mt-hutt-sc-report-\d{4}-\d{2}-\d{2}\.csv$/)]);
    const blob = createObjectUrl.mock.calls[0][0] as Blob;
    const csv = await blob.text();
    expect(csv).toContain("Booked Revenue,100.00");
    expect(csv).toContain("Net Collected,75.00");
    // #3372 (owner, 7 Oct 2026): the shared labels, marked as at today.
    expect(csv).toContain(`${REFUNDS_OWED_LABEL} (as at today),165.00`);
    expect(csv).toContain(`${CREDITS_OWED_LABEL} (as at today),85.00`);
    expect(csv).toContain("Refunds owed (as at today),165.00");
    expect(csv).toContain(
      "Net Collected Warning,Net Collected may understate by $21.00",
    );
    expect(csv).toContain("Possible Additional Ledger Gap,21.00");
    expect(csv).toContain("Bookings With An Additional Ledger Gap,1");
    expect(csv).toContain("Outstanding Additions,25.00");
    expect(csv).not.toContain("Outstanding Additional Payments");
    expect(csv).toContain("Booked Revenue by Month");
    expect(csv).toContain("Month,Booked Revenue,Distinct Bookings");
    // #5348: the period start as an ISO date leads the revenue table.
    expect(csv).toContain("\nPeriod start (ISO),Month,Booked Revenue,Distinct Bookings\n");
    expect(csv).toContain("\n2026-04-01,April 2026,100.00,1\n");
    expect(csv).not.toContain("Booked Revenue Less Outstanding");
  });
});

describe("stale responses never own the screen (#2378 fix round)", () => {
  /**
   * Every filter change refires the report fetch while earlier requests are still
   * in flight, and the figures used to belong to whichever response landed LAST —
   * the mount-time default-range response overwriting a narrowed range's numbers a
   * moment after they rendered. PR #2817's Playwright run caught it as a "wrong
   * cash figure" failure; the fix is the fetch sequence guard in `fetchReports`.
   * This stages exactly that inversion: the FIRST (default-range) response is held
   * back and resolved AFTER the second (narrowed) one.
   */
  it("keeps the latest query's figures when an earlier response lands later", async () => {
    const wideReport = {
      ...EMPTY_REPORT,
      summary: { ...EMPTY_REPORT.summary, totalBookings: 4 },
    };
    const narrowReport = {
      ...EMPTY_REPORT,
      summary: { ...EMPTY_REPORT.summary, totalBookings: 1 },
    };
    let releaseFirst: (() => void) | undefined;
    let call = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        call += 1;
        if (call === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
          return new Response(JSON.stringify(wideReport), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(JSON.stringify(narrowReport), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }),
    );

    render(<ReportsPage />);
    const from = await screen.findByLabelText("From");
    fireEvent.change(from, { target: { value: "2026-03-01" } });

    // The narrowed query's response arrives first and renders its figure.
    const bookingsCard = (await screen.findByText("Total Bookings")).closest(
      ".reports-print-card",
    );
    await waitFor(() => expect(bookingsCard?.textContent).toContain("1"));

    // Now the SUPERSEDED default-range response lands. It must change nothing.
    releaseFirst?.();
    await waitFor(() => expect(call).toBeGreaterThanOrEqual(2));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(bookingsCard?.textContent).toContain("1");
    expect(bookingsCard?.textContent).not.toContain("4");
  });
});

describe("a range the API refuses (#4937)", () => {
  it("shows the API's message in place of the previous range's figures", async () => {
    const message =
      "Reports cover at most 732 days (about two years); this range is 3653 days. Choose a shorter range.";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        url.includes("from=2020-01-01")
          ? new Response(JSON.stringify({ error: message }), {
              status: 400,
              headers: { "Content-Type": "application/json" },
            })
          : new Response(JSON.stringify(EMPTY_REPORT), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
      ),
    );

    render(<ReportsPage />);
    expect(await screen.findByText("Total Bookings")).toBeInTheDocument();

    fireEvent.change(await screen.findByLabelText("From"), {
      target: { value: "2020-01-01" },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByText("Total Bookings")).not.toBeInTheDocument();
  });

  // A refusal is not always JSON: the proxy answers a crashed route with HTML
  // (ALP-589).
  describe("whatever the refusal looks like", () => {
    afterEach(() => vi.unstubAllGlobals());

    const refusedRead = {
      fallback: "Failed to fetch reports",
      submit: async (answer: () => Response | Promise<Response>) => {
        vi.stubGlobal(
          "fetch",
          vi.fn(async (url: string) =>
            url.includes("from=2020-01-01") ? answer() : Response.json(EMPTY_REPORT),
          ),
        );
        render(<ReportsPage />);
        expect(await screen.findByText("Total Bookings")).toBeInTheDocument();
        fireEvent.change(await screen.findByLabelText("From"), {
          target: { value: "2020-01-01" },
        });
      },
    };
    itShowsEveryRefusal(refusedRead);
    // The route needs Finance view access (#5347).
    itWordsABareForbiddenLoad({
      submit: refusedRead.submit,
      viewForbidden:
        "Your admin role cannot view these reports. Finance view access is required. Refresh the page to see the latest permissions.",
    });
    itKeepsAWordedForbiddenLoad(refusedRead);
  });
});

describe("occupancy scope label survives a lost lodge list (#2887)", () => {
  /*
    `/admin/reports` is in the FINANCE area. `FINANCE_ADMIN`, `FINANCE_USER` and
    `ADMIN_MEMBERSHIP` hold no `lodge` entry, so `/api/admin/lodges` is a
    permanent 403 for them — `lodges` comes back empty and `lodges.length > 1`
    is false for exactly the same reason a single-lodge club is false. The
    qualifier then vanished from the occupancy stat card and the chart title,
    and a club-wide figure became indistinguishable from one lodge's.
  */
  afterEach(() => vi.unstubAllGlobals());

  async function renderReports() {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => EMPTY_REPORT })),
    );
    render(<ReportsPage />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
  }

  it("labels the scope when the lodge list is FORBIDDEN", async () => {
    lodgeOptions = { lodges: [], loading: false, failed: false, forbidden: true };
    await renderReports();
    await waitFor(() =>
      expect(screen.getAllByText(/All lodges/i).length).toBeGreaterThan(0),
    );
  });

  it("labels the scope when the lodge list FAILED", async () => {
    lodgeOptions = { lodges: [], loading: false, failed: true, forbidden: false };
    await renderReports();
    await waitFor(() =>
      expect(screen.getAllByText(/All lodges/i).length).toBeGreaterThan(0),
    );
  });

  it("stays unqualified for a club that really has one lodge (ADR-002)", async () => {
    lodgeOptions = {
      lodges: [{ id: "lodge-1", name: "Lodge One" }],
      loading: false,
      failed: false,
      forbidden: false,
    };
    await renderReports();
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());
    expect(screen.queryByText(/All lodges/i)).toBeNull();
  });
});


/**
 * THE DISCRIMINATING ONE (CT-4, #2870).
 *
 * Everything above renders under the default `CLUB_TIME_TEST_ZONE`, which is
 * deliberately the environment's default zone too, so the default range
 * is the same either way and none of it proves the provider was consulted.
 *
 * The range is not cosmetic here. `getReportsDatasetDefaults` takes the club's
 * day back three whole months and forward to the end of ITS month, so a day
 * either side of a month boundary moves BOTH bounds by a month — the officer is
 * shown a different quarter's numbers from the one they asked for, with nothing
 * on screen saying so. This file used to carry a `@/lib/date-only` mock pinning
 * "2026-04-13" for exactly this range; the page stopped importing that module,
 * the mock went dead, and the default range lost its only coverage. That mock
 * is now gone and this is what replaces it.
 */
describe("reports default range comes from the club's zone (CT-4, #2870)", () => {
  const dayIn = (zone: string) =>
    new Intl.DateTimeFormat("en-CA", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      // An independent oracle, not the kernel under test.
    }).format(new Date());

  it("anchors from/to on the PERSISTED club zone's today, not the environment zone's", async () => {
    const chosen = chooseDivergentClubZone({
      subject: "the club's today at the frozen instant",
      answerKey: "day",
      cases: [
        // -6: still 30 June, so the window is 1 Mar .. 30 Jun.
        { zone: "America/Denver", day: "2026-06-30", from: "2026-03-01", to: "2026-06-30" },
        // +14: already 1 July, so it is 1 Apr .. 31 Jul — a different quarter.
        { zone: "Pacific/Kiritimati", day: "2026-07-01", from: "2026-04-01", to: "2026-07-31" },
      ],
      answerFor: dayIn,
      // NOT `["UTC"]` — see the chooser's note on "today" assertions.
    });
    const environmentDay = dayIn(ENVIRONMENT_CLUB_ZONE);
    // The literals above are hand-written; this cross-checks them against the
    // pure defaults helper so a typo in one of the four cannot pass silently.
    expect(getReportsDatasetDefaults(chosen.day)).toMatchObject({
      from: chosen.from,
      to: chosen.to,
    });

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => EMPTY_REPORT })),
    );
    render(<ReportsPage />, {
      wrapper: ({ children }: { children: ReactNode }) => (
        <ClubFormatTestProvider>
          <ClubTimeProvider zone={chosen.zone} locale={CLUB_FORMAT_TEST.locale}>{children}</ClubTimeProvider>
        </ClubFormatTestProvider>
      ),
    });
    await waitFor(() => expect(global.fetch).toHaveBeenCalled());

    const requested = String(
      (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] ?? "",
    );
    expect(requested).toContain(`from=${chosen.from}`);
    expect(requested).toContain(`to=${chosen.to}`);
    const environmentDefaults = getReportsDatasetDefaults(environmentDay);
    expect(requested).not.toContain(`from=${environmentDefaults.from}`);
  });
});

describe("heading outline (#5216)", () => {
  // The report's print-only "Reports" title is an h1 that is display:none on
  // screen.
  beforeAll(applyTailwindHiddenRule);

  function answerWith(response: () => Response | Promise<Response>) {
    vi.stubGlobal("fetch", vi.fn(async () => response()));
  }

  it("loading: the page h1 alone", () => {
    answerWith(() => new Promise<Response>(() => {}));
    render(<ReportsPage />);
    expectSoundOutline("Reports");
  });

  it("loaded with figures: every card a level 2 under the h1", async () => {
    answerWith(() =>
      Response.json({
        ...EMPTY_REPORT,
        summary: { ...EMPTY_REPORT.summary, totalBookings: 2, memberGuests: 1, nonMemberGuests: 1 },
        statusBreakdown: { ...EMPTY_REPORT.statusBreakdown, confirmed: 2 },
        occupancy: [{ date: "2026-07-01", occupiedBeds: 2, availableBeds: 8, occupancyRate: 20 }],
        revenue: [
          {
            periodStart: "2026-07-01",
            periodEnd: "2026-07-31",
            label: "Jul",
            tooltipLabel: "July 2026",
            revenueCents: 10_000,
            bookingCount: 2,
          },
        ],
        trends: [
          {
            week: "2026-06-29",
            total: 2,
            pending: 0,
            paymentPending: 0,
            confirmed: 2,
            paid: 0,
            awaitingReview: 0,
            completed: 0,
          },
        ],
      }),
    );
    render(<ReportsPage />);
    expect(await screen.findByText("Total Bookings")).toBeInTheDocument();
    expectSoundOutline("Reports");
    expect(screen.getByRole("heading", { level: 2, name: /Booking Status Breakdown/ })).toBeInTheDocument();
  });

  it("loaded but empty", async () => {
    answerWith(() => Response.json(EMPTY_REPORT));
    render(<ReportsPage />);
    expect(await screen.findByText("Total Bookings")).toBeInTheDocument();
    expectSoundOutline("Reports");
  });

  it("error", async () => {
    answerWith(() => Response.json({ error: "Reports are unavailable." }, { status: 500 }));
    render(<ReportsPage />);
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expectSoundOutline("Reports");
  });
});
