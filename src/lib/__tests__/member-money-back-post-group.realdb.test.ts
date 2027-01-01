import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { buildGroupLedgerHistories, GROUP_HISTORIES, stripGroupLines, type GroupHistory, type GroupHistoryName } from "@/lib/__tests__/support/booking-ledger-group-history";
import { cleanHistories, historyNames, seedHistoryFixtures } from "@/lib/__tests__/support/booking-ledger-history";
import { groupProjection, lookAtGroup } from "@/lib/__tests__/support/member-money-group-trial";
import { assertSafeRaceDbUrl } from "@/lib/__tests__/support/race-db-url";

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";
const PREFIX = "race-1441-";
const NAMES = historyNames(PREFIX);
let prisma: PrismaClient;

(RUN ? describe : describe.skip)("the member-money trial run of a paid group, against PostgreSQL and the real writers (#4521)", () => {
  let built: Record<GroupHistoryName, GroupHistory>;
  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Member-money group trial run");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    await cleanHistories(prisma, PREFIX);
    await seedHistoryFixtures(prisma, PREFIX);
    built = await buildGroupLedgerHistories(prisma, NAMES, PREFIX, { keepLines: true });
  }, 300_000);
  afterAll(async () => { if (prisma) await cleanHistories(prisma, PREFIX); }, 120_000);

  it.each(GROUP_HISTORIES.filter((name) => name !== "group-legacy-cancel"))("%s", async (name) => {
    const g = built[name];
    const live = await groupProjection(prisma, g.settlement);
    const held = await lookAtGroup(prisma, g.settlement);
    console.log(name, JSON.stringify(held.outcome));
    await stripGroupLines(prisma, g);
    const stripped = await lookAtGroup(prisma, g.settlement);
    console.log(name, JSON.stringify(stripped.outcome));
    expect(held.outcome.kind).toBe("GROUP_ALREADY_POSTED");
    expect(stripped.outcome.kind).toBe("GROUP_READY");
    expect(stripped.journal.balances).toEqual(live.balances);
    expect(stripped.journal.debts).toEqual(live.debts);
  }, 60_000);
});
