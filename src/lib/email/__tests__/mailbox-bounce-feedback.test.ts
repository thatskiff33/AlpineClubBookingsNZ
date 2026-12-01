import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
  #5517 (INV-INT-048): what one message read from the club's bounce mailbox
  changes, through the mailbox adapter and the one feedback rule
  (`delivery-feedback.ts`, INV-INT-044), with only the database faked.

  The store honours every filter it is given (the Message-ID, the status and
  the sent-since date), so an adapter that dropped one would match a row here
  that it must not.
*/

type Row = {
  id: string;
  to: string;
  status: "QUEUED" | "SENT" | "FAILED" | "BOUNCED" | "SUPPRESSED";
  messageId: string | null;
  providerMessageId: string | null;
  errorMessage: string | null;
  createdAt: Date;
};

type Suppression = {
  id: string;
  email: string;
  eventCount: number;
  suppressedAt: Date | null;
  clearedAt: Date | null;
  lastEventType: string;
  lastProviderMessageId: string | null;
  lastBounceType: string | null;
  lastBounceSubType: string | null;
  [key: string]: unknown;
};

const store = vi.hoisted(() => ({ rows: [] as Row[], suppressions: [] as Suppression[], txDelegates: [] as object[] }));

function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([key, condition]) => {
    if (condition === undefined) return true;
    const value = row[key];
    if (condition && typeof condition === "object" && !(condition instanceof Date)) {
      const filter = condition as { in?: unknown[]; not?: unknown; gte?: Date };
      if ("in" in filter) return (filter.in ?? []).includes(value);
      if ("not" in filter) return value !== filter.not;
      if ("gte" in filter) return value instanceof Date && value.getTime() >= filter.gte!.getTime();
    }
    return value === condition;
  });
}

const newestFirst = (a: Row, b: Row) => b.createdAt.getTime() - a.createdAt.getTime();

vi.mock("@/lib/prisma", () => {
  const client = {
    emailLog: {
      findMany: vi.fn(async ({ where, take }: { where: Record<string, unknown>; take?: number }) =>
        store.rows.filter((row) => matches(row, where)).sort(newestFirst).slice(0, take),
      ),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        store.rows.filter((row) => matches(row, where)).sort(newestFirst)[0] ?? null,
      ),
      updateMany: vi.fn(async ({ where, data }: { where: Record<string, unknown>; data: Partial<Row> }) => {
        const hit = store.rows.filter((row) => matches(row, where));
        for (const row of hit) Object.assign(row, data);
        return { count: hit.length };
      }),
    },
    emailSuppression: {
      findUnique: vi.fn(async ({ where }: { where: { email: string } }) =>
        store.suppressions.find((s) => s.email === where.email) ?? null,
      ),
      findFirst: vi.fn(async ({ where }: { where: Record<string, unknown> }) =>
        store.suppressions.find((s) => s.email === where.email && s.suppressedAt && !s.clearedAt) ?? null,
      ),
      create: vi.fn(async ({ data }: { data: Suppression }) => {
        const row = { ...data, id: `sup-${store.suppressions.length + 1}` };
        store.suppressions.push(row);
        return row;
      }),
      update: vi.fn(async ({ where, data }: { where: { email: string }; data: Partial<Suppression> }) => {
        const row = store.suppressions.find((s) => s.email === where.email)!;
        Object.assign(row, data);
        return row;
      }),
    },
  };
  return {
    prisma: {
      ...client,
      // One transaction, as PostgreSQL runs it: every write in it lands, or,
      // when the work throws, none does.
      // The work is handed its own client, as Prisma's is: the same stand-in
      // methods, reached through delegates of their own, so a test can tell from
      // a call's `this` whether it ran inside the transaction or on the shared client.
      $transaction: vi.fn(async (work: (tx: typeof client) => Promise<unknown>) => {
        const before = structuredClone({ rows: store.rows, suppressions: store.suppressions });
        const tx = {
          emailLog: Object.create(client.emailLog) as typeof client.emailLog,
          emailSuppression: Object.create(client.emailSuppression) as typeof client.emailSuppression,
        };
        store.txDelegates = [tx.emailLog, tx.emailSuppression];
        try {
          return await work(tx);
        } catch (error) {
          store.rows = before.rows;
          store.suppressions = before.suppressions;
          throw error;
        }
      }),
    },
  };
});
vi.mock("@/lib/logger", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const { applyMailboxBounce, MAILBOX_BOUNCE_MATCH_WINDOW_DAYS } = await import("../mailbox-bounce-feedback");
const { applyDeliveryFeedback } = await import("../delivery-feedback");
const { prisma } = await import("@/lib/prisma");

const NOW = new Date("2026-07-01T00:00:00.000Z");
const DAY_MS = 24 * 60 * 60 * 1000;

function sample(name: string): string {
  return readFileSync(new URL(`./fixtures/bounces/${name}`, import.meta.url), "latin1");
}

function sentRow(overrides: Partial<Row> & Pick<Row, "id">): Row {
  return {
    to: "member@example.com",
    status: "SENT",
    messageId: null,
    providerMessageId: null,
    errorMessage: null,
    createdAt: new Date(NOW.getTime() - DAY_MS),
    ...overrides,
  };
}

const POSTFIX_ID = "<0f6b2a1c-postfix-sample@club.example.org>";
const SENDMAIL_ID = "<5c2d0e91-sendmail-sample@club.example.org>";

function statusOf(id: string) {
  return store.rows.find((row) => row.id === id)?.status;
}

function activeSuppression(email: string) {
  return store.suppressions.find((s) => s.email === email && s.suppressedAt && !s.clearedAt) ?? null;
}

beforeEach(() => {
  vi.clearAllMocks();
  store.rows = [];
  store.suppressions = [];
  store.txDelegates = [];
});

describe("applyMailboxBounce", () => {
  it("blocks the address of a permanent bounce at once and marks only the email it returns", async () => {
    store.rows = [
      sentRow({ id: "named", messageId: POSTFIX_ID }),
      sentRow({ id: "other-to-same-address", messageId: "<another@club.example.org>" }),
    ];

    await expect(applyMailboxBounce(sample("postfix-permanent.txt"), NOW)).resolves.toEqual({
      outcome: "applied",
      emailLogsMarked: 1,
    });

    expect(statusOf("named")).toBe("BOUNCED");
    expect(store.rows.find((row) => row.id === "named")?.errorMessage).toBe(
      "Permanent bounce reported by the club's bounce mailbox",
    );
    expect(statusOf("other-to-same-address")).toBe("SENT");
    expect(activeSuppression("member@example.com")).toMatchObject({
      eventCount: 1,
      lastBounceType: "Permanent",
      lastBounceSubType: "5.1.1",
    });
  });

  it("matches an address whatever its case, and a header id however it is bracketed", async () => {
    store.rows = [sentRow({ id: "exim", to: "Member@Example.com", messageId: "7d1e33aa-exim-sample@club.example.org" })];

    await expect(applyMailboxBounce(sample("exim-permanent.txt"), NOW)).resolves.toMatchObject({ outcome: "applied" });
    expect(statusOf("exim")).toBe("BOUNCED");
    expect(activeSuppression("member@example.com")).not.toBeNull();
  });

  it("blocks after a server gives up retrying only from the second such bounce, the existing threshold", async () => {
    store.rows = [
      sentRow({ id: "first", messageId: SENDMAIL_ID }),
      sentRow({ id: "second", messageId: "<second-reminder@club.example.org>" }),
    ];

    await applyMailboxBounce(sample("sendmail-expired.txt"), NOW);
    expect(statusOf("first")).toBe("BOUNCED");
    expect(activeSuppression("member@example.com")).toBeNull();

    const second = sample("sendmail-expired.txt").replace(SENDMAIL_ID, "<second-reminder@club.example.org>");
    await applyMailboxBounce(second, NOW);
    expect(statusOf("second")).toBe("BOUNCED");
    expect(activeSuppression("member@example.com")).toMatchObject({ eventCount: 2 });
  });

  it("changes nothing the second time it reads the same bounce", async () => {
    store.rows = [sentRow({ id: "first", messageId: SENDMAIL_ID })];

    await applyMailboxBounce(sample("sendmail-expired.txt"), NOW);
    const afterFirst = structuredClone({ rows: store.rows, suppressions: store.suppressions });

    await expect(applyMailboxBounce(sample("sendmail-expired.txt"), NOW)).resolves.toEqual({
      outcome: "names-no-email",
      emailLogsMarked: 0,
    });
    // One temporary bounce counted twice would have blocked the address.
    expect({ rows: store.rows, suppressions: store.suppressions }).toEqual(afterFirst);
  });

  it("marks the email and writes the suppression as one transaction, the mark first", async () => {
    store.rows = [sentRow({ id: "first", messageId: SENDMAIL_ID })];
    await applyMailboxBounce(sample("sendmail-expired.txt"), NOW);

    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    const markedAt = vi.mocked(prisma.emailLog.updateMany).mock.invocationCallOrder[0];
    const suppressedAt = vi.mocked(prisma.emailSuppression.create).mock.invocationCallOrder[0];
    expect(markedAt).toBeLessThan(suppressedAt);
  });

  it("writes the mark and the suppression through the transaction's client, never the shared one", async () => {
    store.rows = [sentRow({ id: "first", messageId: POSTFIX_ID })];
    await applyMailboxBounce(sample("postfix-permanent.txt"), NOW);

    // A write on the shared client would commit on its own even when the
    // transaction rolls back, leaving a suppression with no mark (or the reverse).
    const [txEmailLog, txSuppression] = store.txDelegates;
    expect(vi.mocked(prisma.emailLog.updateMany).mock.contexts).toEqual([txEmailLog]);
    const suppressionCalls = [
      ...vi.mocked(prisma.emailSuppression.findUnique).mock.contexts,
      ...vi.mocked(prisma.emailSuppression.create).mock.contexts,
      ...vi.mocked(prisma.emailSuppression.update).mock.contexts,
    ];
    expect(suppressionCalls.length).toBeGreaterThanOrEqual(2);
    for (const context of suppressionCalls) expect(context).toBe(txSuppression);
  });

  it("writes no suppression when another run marked the email first, so one temporary bounce is counted once", async () => {
    store.rows = [sentRow({ id: "first", messageId: SENDMAIL_ID })];
    // Both runs found the row still markable; the other one's mark then landed
    // first, with the suppression it wrote, so this run's guarded mark moves nothing.
    // `as never`: the stand-in answers with a plain promise, not Prisma's own.
    vi.mocked(prisma.emailLog.updateMany).mockImplementationOnce((async () => {
      store.rows[0].status = "BOUNCED";
      store.suppressions.push({
        id: "sup-other-run",
        email: "member@example.com",
        eventCount: 1,
        suppressedAt: null,
        clearedAt: null,
        lastEventType: "bounce",
        lastProviderMessageId: SENDMAIL_ID,
        lastBounceType: "Transient",
        lastBounceSubType: "4.4.7",
      });
      return { count: 0 };
    }) as never);

    await expect(applyMailboxBounce(sample("sendmail-expired.txt"), NOW)).resolves.toEqual({
      outcome: "names-no-email",
      emailLogsMarked: 0,
    });
    expect(prisma.emailSuppression.findUnique).not.toHaveBeenCalled();
    expect(prisma.emailSuppression.create).not.toHaveBeenCalled();
    expect(prisma.emailSuppression.update).not.toHaveBeenCalled();
    expect(store.suppressions).toEqual([expect.objectContaining({ eventCount: 1, suppressedAt: null })]);
  });

  it("leaves neither write when the run dies between them, and the next read does both, counting once", async () => {
    store.rows = [sentRow({ id: "first", messageId: SENDMAIL_ID })];
    vi.mocked(prisma.emailSuppression.create).mockRejectedValueOnce(new Error("connection lost"));

    await expect(applyMailboxBounce(sample("sendmail-expired.txt"), NOW)).rejects.toThrow("connection lost");
    expect(statusOf("first")).toBe("SENT");
    expect(store.suppressions).toEqual([]);

    await expect(applyMailboxBounce(sample("sendmail-expired.txt"), NOW)).resolves.toEqual({
      outcome: "applied",
      emailLogsMarked: 1,
    });
    expect(statusOf("first")).toBe("BOUNCED");
    expect(store.suppressions).toEqual([expect.objectContaining({ eventCount: 1, suppressedAt: null })]);
  });

  it("marks the row it matched on the recipient, even when a newer row shares its Message-ID", async () => {
    store.rows = [
      sentRow({ id: "to-member", messageId: POSTFIX_ID, createdAt: new Date(NOW.getTime() - 2 * DAY_MS) }),
      sentRow({ id: "newer-to-someone-else", to: "someone@example.net", messageId: POSTFIX_ID }),
    ];
    await applyMailboxBounce(sample("postfix-permanent.txt"), NOW);
    expect(statusOf("to-member")).toBe("BOUNCED");
    expect(statusOf("newer-to-someone-else")).toBe("SENT");
  });

  it("counts a mailbox report and SES's report of one temporary bounce once, for a club on SES that names a mailbox", async () => {
    store.rows = [sentRow({ id: "via-ses", messageId: SENDMAIL_ID, providerMessageId: "0100018c-ses-assigned-000000" })];
    await applyMailboxBounce(sample("sendmail-expired.txt"), NOW);
    await applyDeliveryFeedback({
      service: "aws-ses",
      kind: "temporary-bounce",
      recipients: ["member@example.com"],
      providerMessageId: "0100018c-ses-assigned-000000",
      sentMessageIds: [],
      emailLogId: null,
      reportId: "fb-1",
      providerDetail: { bounceType: "Transient", bounceSubType: "General", complaintFeedbackType: null },
    });
    expect(store.suppressions).toEqual([expect.objectContaining({ eventCount: 1, suppressedAt: null })]);
  });

  describe("changes nothing", () => {
    beforeEach(() => {
      store.rows = [sentRow({ id: "named", messageId: POSTFIX_ID })];
    });

    async function expectUnchanged(raw: string, outcome: "not-a-bounce" | "names-no-email") {
      const before = structuredClone(store.rows);
      await expect(applyMailboxBounce(raw, NOW)).resolves.toEqual({ outcome, emailLogsMarked: 0 });
      expect(store.rows).toEqual(before);
      expect(store.suppressions).toEqual([]);
    }

    it("for mail that is not a bounce", async () => {
      await expectUnchanged(sample("auto-reply.txt"), "not-a-bounce");
    });

    it("for a delay warning", async () => {
      await expectUnchanged(sample("postfix-delayed.txt").replace("<9a8b7c6d-delayed-sample@club.example.org>", POSTFIX_ID), "not-a-bounce");
    });

    it("for a bounce that returns no Message-ID", async () => {
      await expectUnchanged(sample("no-returned-message.txt"), "names-no-email");
    });

    it("for a bounce carrying an id the app never issued", async () => {
      await expectUnchanged(sample("postfix-permanent.txt").replace(POSTFIX_ID, "<forged-guess@club.example.org>"), "names-no-email");
    });

    it("for a bounce naming a real id but another address, as a forger who saw one email would", async () => {
      await expectUnchanged(
        sample("postfix-permanent.txt").replace(/member@example\.com/g, "victim@example.com"),
        "names-no-email",
      );
    });

    it("for a bounce about an email sent before the matching window", async () => {
      store.rows[0].createdAt = new Date(NOW.getTime() - (MAILBOX_BOUNCE_MATCH_WINDOW_DAYS + 1) * DAY_MS);
      await expectUnchanged(sample("postfix-permanent.txt"), "names-no-email");
    });

    it("for a bounce about an email that was withheld, not sent", async () => {
      store.rows[0].status = "SUPPRESSED";
      await expectUnchanged(sample("postfix-permanent.txt"), "names-no-email");
    });
  });
});
