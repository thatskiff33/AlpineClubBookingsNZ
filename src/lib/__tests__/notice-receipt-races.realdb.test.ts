/**
 * Real-PostgreSQL proof of ALP-1265: a member opening or acknowledging one
 * notice twice at the same moment, from a double click or two tabs.
 *
 * Both routes added the receipt with an empty-update `upsert`, which Prisma runs
 * as a read and then a separate insert. The second request read "no receipt"
 * before the first one's was saved, and its insert failed on the unique key
 * (P2002), a 500. Each "at once" case stops one request just before a write,
 * lets the other run to its answer, and then lets the first go on. The "one
 * after the other" cases are plain repeats.
 *
 * Owns and cleans its `race-1265-` rows on the guarded, disposable loopback
 * PostgreSQL (#1881). Only the signed-in member is faked: the notice and its
 * audience check are real.
 */
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { assertSafeRaceDbUrl } from "./support/race-db-url";
import { gateStatements } from "./support/race-statement-gate";

const PREFIX = "race-1265-";
const MEMBER = `${PREFIX}member`;
const NOTICE = `${PREFIX}notice`;
const owned = { startsWith: PREFIX };

vi.mock("@/lib/session-guards", () => ({
  requireActiveSession: vi.fn(async () => ({ ok: true, session: { user: { id: "race-1265-member" } } })),
}));

const RUN = process.env.RUN_CONCURRENCY_RACE_TESTS === "1";
const RACE_DB_URL = process.env.CONCURRENCY_RACE_DATABASE_URL ?? "";

/** The first request's moment, and the later one's. */
const FIRST = new Date("2026-07-01T00:00:00.000Z");
const LATER = new Date("2026-07-01T00:05:00.000Z");

type Press = "open" | "acknowledge";

let prisma: PrismaClient;
let routes: Record<Press, (request: Request, context: { params: Promise<{ id: string }> }) => Promise<Response>>;

async function deleteFixtures() {
  await prisma.notice.deleteMany({ where: { id: owned } });
  await prisma.member.deleteMany({ where: { id: owned } });
}

/** One request at `at`: its status, or the error Next.js would answer as a 500. */
function press(which: Press, at: Date): Promise<unknown> {
  vi.setSystemTime(at);
  const request = new Request(`https://club.example.test/api/notices/${NOTICE}`, { method: "POST" });
  return routes[which](request, { params: Promise.resolve({ id: NOTICE }) }).then(
    (response) => response.status,
    (error: unknown) => error,
  );
}

const receipts = () => prisma.noticeReadReceipt.findMany({
  where: { noticeId: NOTICE }, select: { memberId: true, readAt: true, acknowledgedAt: true },
});
const receipt = (readAt: Date, acknowledgedAt: Date | null) => [{ memberId: MEMBER, readAt, acknowledgedAt }];

(RUN ? describe : describe.skip)("a member's receipt for one notice, written twice at once, on real PostgreSQL (ALP-1265)", () => {
  let gates: ReturnType<typeof gateStatements>;
  /** Hold the next write of this kind to the receipt, just before it is sent. */
  const holdWrite = (verb: "INSERT" | "UPDATE") =>
    gates.hold("before", ({ text }) => text.startsWith(verb) && text.includes('"NoticeReadReceipt"'));

  beforeAll(async () => {
    assertSafeRaceDbUrl(RACE_DB_URL, "Notice receipt race");
    process.env.DATABASE_URL = RACE_DB_URL;
    ({ prisma } = await import("@/lib/prisma"));
    routes = {
      open: (await import("@/app/api/notices/[id]/read/route")).POST,
      acknowledge: (await import("@/app/api/notices/[id]/acknowledge/route")).POST,
    };
  });

  beforeEach(async () => {
    await deleteFixtures();
    await prisma.member.create({
      data: { id: MEMBER, email: `${MEMBER}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Notice", lastName: "Reader", ageTier: "ADULT" },
      select: { id: true },
    });
    await prisma.notice.create({
      data: {
        id: NOTICE, title: "Hut closed", bodyHtml: "<p>Closed</p>", status: "PUBLISHED", requiresAcknowledgement: true,
        publishedAt: new Date("2026-06-01T00:00:00.000Z"), audiences: { create: { kind: "MEMBER", memberId: MEMBER } },
      },
      select: { id: true },
    });
    gates = gateStatements();
  });

  afterEach(() => gates.restore());

  afterAll(async () => {
    if (prisma) await deleteFixtures();
  });

  it.each([
    { held: "open", other: "open", saved: receipt(LATER, null) },
    { held: "acknowledge", other: "acknowledge", saved: receipt(LATER, LATER) },
    { held: "open", other: "acknowledge", saved: receipt(LATER, LATER) },
    // The acknowledgement keeps the moment it was pressed, on the receipt the open added.
    { held: "acknowledge", other: "open", saved: receipt(LATER, FIRST) },
  ] as const)("at once, never opened before: $held is about to add the receipt when $other adds it, and both succeed", async ({ held, other, saved }) => {
    const adding = holdWrite("INSERT");
    const first = press(held, FIRST);
    await adding.reached;

    expect(await press(other, LATER)).toBe(200);
    adding.release();

    expect(await first).toBe(200);
    expect(await receipts()).toEqual(saved);
  });

  it("at once, already opened: of two acknowledgements, the one saved first keeps its time", async () => {
    expect(await press("open", FIRST)).toBe(200);
    const stamping = holdWrite("UPDATE");
    const first = press("acknowledge", FIRST);
    await stamping.reached;

    expect(await press("acknowledge", LATER)).toBe(200);
    stamping.release();

    expect(await first).toBe(200);
    expect(await receipts()).toEqual(receipt(FIRST, LATER));
  });

  it.each([
    { first: "open", again: "open", saved: receipt(FIRST, null) },
    { first: "acknowledge", again: "acknowledge", saved: receipt(FIRST, FIRST) },
    { first: "open", again: "acknowledge", saved: receipt(FIRST, LATER) },
    { first: "acknowledge", again: "open", saved: receipt(FIRST, FIRST) },
  ] as const)("one after the other: $first, then $again five minutes later", async ({ first, again, saved }) => {
    expect(await press(first, FIRST)).toBe(200);
    expect(await press(again, LATER)).toBe(200);
    expect(await receipts()).toEqual(saved);
  });
});
