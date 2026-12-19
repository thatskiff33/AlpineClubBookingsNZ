// @vitest-environment jsdom

/**
 * The status page's "Record lookups" row (ALP-944). The operator must be able to
 * read, without knowing any internal token, whether record lookups work, why not
 * when they do not, and whether the deploy has set the read-only role up.
 */

import type { ReactNode } from "react";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { ClubTimeProvider } from "@/components/club-time-provider";
import {
  DIAGNOSTICS_RECORD_LOOKUP_LIMITS,
  DIAGNOSTICS_RECORD_LOOKUP_LIMIT_DESCRIPTIONS,
} from "@/lib/ai-diagnostics-blockers";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";

import { RecordLookupsStatus } from "../_components/record-lookups-status";

afterEach(cleanup);

function Club({ children }: { children: ReactNode }) {
  return (
    <ClubTimeProvider zone="Pacific/Auckland" locale={CLUB_FORMAT_TEST.locale}>
      {children}
    </ClubTimeProvider>
  );
}

describe("RecordLookupsStatus", () => {
  it("says lookups work and when, in the club's time, and by which release the deploy set the role up", () => {
    render(
      <RecordLookupsStatus
        recordLookups={null}
        provisioned={{ at: "2026-06-30T22:00:00.000Z", release: "v2026.12.1" }}
      />,
      { wrapper: Club },
    );
    expect(screen.getByText("Working")).toBeTruthy();
    // 22:00 UTC on 30 June is 1 July in New Zealand: the club's day, not the host's.
    expect(
      screen.getByText(/^Set up by the deploy on 1 Jul 2026.*, release v2026\.12\.1\.$/),
    ).toBeTruthy();
    expect(screen.getByText(/read-only database login/)).toBeTruthy();
  });

  it.each(DIAGNOSTICS_RECORD_LOOKUP_LIMITS)(
    "names why lookups are unavailable for %s, in the shared wording",
    (limit) => {
      render(<RecordLookupsStatus recordLookups={limit} provisioned={null} />, {
        wrapper: Club,
      });
      expect(screen.getByText("Not available")).toBeTruthy();
      expect(
        screen.getByText(DIAGNOSTICS_RECORD_LOOKUP_LIMIT_DESCRIPTIONS[limit]),
      ).toBeTruthy();
      expect(screen.getByText("The deploy has not set this up yet.")).toBeTruthy();
      expect(screen.queryByText(limit)).toBeNull();
    },
  );

  it("leaves the release out rather than printing a placeholder when the deploy could not name one", () => {
    render(
      <RecordLookupsStatus
        recordLookups={null}
        provisioned={{ at: "2026-06-30T22:00:00.000Z", release: null }}
      />,
      { wrapper: Club },
    );
    expect(screen.getByText(/^Set up by the deploy on 1 Jul 2026[^,]*,?[^,]*\.$/)).toBeTruthy();
    expect(screen.queryByText(/release/)).toBeNull();
  });
});
