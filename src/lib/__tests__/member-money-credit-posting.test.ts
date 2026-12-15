/**
 * The credit door's skip decisions (#4517, M5b), pure: which lots an application may spend,
 * which posted applications a give-back may release, and which charge an application may collect.
 * What PostgreSQL then stores is `member-money-credit-writers.realdb.test.ts`.
 */
import { describe, expect, it } from "vitest";
import { applicationCollectionSkip, chargeDebtorSkip, releasesForGiveBack, slicesFromLots } from "@/lib/member-money/internal/credit-skip-rules";

const lot = (id: string, posted: boolean, remaining: number) => ({ id, posted, remaining });
const open = (id: string, cents: number) => ({
  id, applicationKey: `credit:row|${id}|booking-charge:b1`, amountCents: cents, sourceLineId: `line-${id}`,
  creditLotId: "lot-1", obligationKey: "booking-charge:b1", memberId: "m1" as string | null, rowId: "row",
});

describe("credit door skip decisions", () => {
  it("spends posted lots in the order given and stops before an older unposted lot", () => {
    expect(slicesFromLots([lot("old", true, 0), lot("next", true, 40)], 30)).toEqual({ slices: [{ creditLotId: "next", cents: 30 }] });
    expect(slicesFromLots([lot("old", false, 0), lot("next", true, 40)], 30)).toEqual({ skip: "older unposted lot" });
    expect("skip" in slicesFromLots([lot("old", true, 40), lot("later", false, 0)], 30)).toBe(false);
    expect(slicesFromLots([lot("old", true, 10)], 30)).toEqual({ skip: "over remaining" });
  });

  it("skips an application a give-back already reduced, or that would collect more than the charge", () => {
    expect(applicationCollectionSkip({ unjournaledGiveBack: true, collectedCents: 0, liveChargeCents: 20_000, applicationCents: 1_000 })).toBe("unjournaled give-back");
    expect(applicationCollectionSkip({ unjournaledGiveBack: false, collectedCents: 500, liveChargeCents: 1_000, applicationCents: 600 })).toBe("over the live charge");
    expect(applicationCollectionSkip({ unjournaledGiveBack: false, collectedCents: 500, liveChargeCents: 1_000, applicationCents: 500 })).toBeNull();
  });

  it("releases oldest open applications and sets keepCents on a partial last slice", () => {
    const drawn = releasesForGiveBack([open("a", 40), open("b", 40)], 50, "m1");
    expect("releases" in drawn && drawn.releases.map((release) => [release.applicationId, release.keepCents])).toEqual([["a", 0], ["b", 30]]);
    expect(releasesForGiveBack([open("a", 40)], 50, "m1")).toEqual({ skip: "over give-back" });
    expect(releasesForGiveBack([{ ...open("a", 40), memberId: "merged-away" }, open("b", 40)], 10, "m1")).toEqual({ skip: "merged member" });
  });

  it("collects only against a root charge that names the spending member", () => {
    expect(chargeDebtorSkip(null, "m1")).toBe("no charge obligation");
    expect(chargeDebtorSkip({ debtorKind: "MEMBER", memberId: "m1", superseded: false }, "m1")).toBeNull();
    expect(chargeDebtorSkip({ debtorKind: "MEMBER", memberId: "merged-away", superseded: false }, "m1")).toBe("merged member");
    expect(chargeDebtorSkip({ debtorKind: "MEMBER", memberId: "m1", superseded: true }, "m1")).toBe("merged member");
    expect(chargeDebtorSkip({ debtorKind: "ORGANISATION", memberId: null, superseded: false }, "m1")).toBe("merged member");
  });
});
