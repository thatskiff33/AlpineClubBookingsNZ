import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

import {
  readOuterTransaction,
  stripSqlComments,
} from "../../../prisma/migration-verification/split-statements";

const MIGRATIONS_DIR = path.join(process.cwd(), "prisma", "migrations");

/**
 * Statements that END a transaction or start a second one. `ROLLBACK TO
 * <savepoint>` is deliberately not one of them: it unwinds to a savepoint and
 * leaves the transaction open, which is an ordinary thing for a migration to do.
 */
const TRANSACTION_CONTROL =
  /^\s*(?:BEGIN|START\s+TRANSACTION|COMMIT|END|ABORT|ROLLBACK(?!\s+TO\b)|PREPARE\s+TRANSACTION)\b/i;

function migrationNames(): string[] {
  return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Transaction-control statements in a script BEYOND its own single outer
 * `BEGIN;`/`COMMIT;` envelope, if it has one.
 *
 * COMMENT-AWARE, AND THAT IS THE WHOLE POINT (#3369). The original matcher
 * anchored `BEGIN;` at the first byte of the file, so it missed the envelope of
 * every `rollback.sql`: each opens with its operator header, a block of `--`
 * comments. Each was treated as having no envelope at all, and its
 * `BEGIN;`/`COMMIT;` counted as loose transaction control that nothing was
 * looking at.
 */
function transactionControlBeyondOuterEnvelope(sql: string): string[] {
  return readOuterTransaction(sql).inner.filter((statement) =>
    TRANSACTION_CONTROL.test(statement),
  );
}

/**
 * The newest migration on `main` when the rule below arrived (ALP-1227). It and
 * everything before it is exempt: 317 of them break the rule, and a merged
 * migration is never edited. Do not move this forward to let a new file through:
 * docs/BLUE_GREEN_MIGRATION_POLICY.md ("One transaction per migration") says when
 * it may move.
 */
const ENVELOPE_RULE_CUT_OFF =
  "20270115080000_manual_refund_task_late_cash_payments";

/** How a migration states, in its own header, why it cannot have an envelope. */
const ENVELOPE_EXCEPTION_MARKER = "NO OUTER TRANSACTION:";
const ENVELOPE_EXCEPTION_MIN_REASON = 40;

/**
 * The exception counts only in the comments above the first statement, so the
 * same words in a string or a function body never do. `stripSqlComments` keeps
 * every offset, so the first character it leaves is where the header ends.
 */
function statesEnvelopeException(sql: string): boolean {
  const firstStatement = stripSqlComments(sql).search(/\S/);
  const header = firstStatement === -1 ? sql : sql.slice(0, firstStatement);
  return header.split(/\r?\n/).some((line) => {
    const [before, reason] = line.split(ENVELOPE_EXCEPTION_MARKER, 2);
    return (
      before?.trim() === "--" &&
      (reason?.trim().length ?? 0) >= ENVELOPE_EXCEPTION_MIN_REASON
    );
  });
}

/** Migrations after the cut-off that could be left part applied (ALP-1227). */
function migrationsMissingEnvelope(
  migrations: { name: string; sql: string }[],
): string[] {
  return migrations
    .filter(({ name }) => name > ENVELOPE_RULE_CUT_OFF)
    .filter(({ sql }) => {
      const { enveloped, inner } = readOuterTransaction(sql);
      return !enveloped && inner.length > 1 && !statesEnvelopeException(sql);
    })
    .map(({ name }) => name);
}

describe("committed migration SQL steers no transaction but its own (#3369)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  /*
    WHY THIS IS A SEPARATE FILE, AND A STATIC ONE.

    A nested `BEGIN`/`COMMIT` inside a migration or a rollback script is a defect
    on its own terms, whatever runs it: PostgreSQL answers the nested `BEGIN`
    with a warning and then HONOURS the inner `COMMIT`, so the script commits
    half of itself and a later failure can no longer roll the rest back. An
    operator pasting the file gets that behaviour just as a test harness does.

    It was found by a harness, though, and the harness is why it mattered so
    much at the time. Verification cases used to wrap their work in
    BEGIN/ROLLBACK and run migrations inside it, so a surviving `COMMIT` made
    the case's own seed rows PERMANENT. Measured on a real PostgreSQL before the
    fix: after #3369's two reverse scripts ran, the shared chain database still
    held the case's 4 bookings and 3 members, `Booking.memberId` was back to NOT
    NULL because a rollback script's `SET NOT NULL` had committed, and replaying
    the next migration died on "null value in column memberId violates not-null
    constraint". Nothing in that failure pointed at a rollback script.

    That harness no longer rewrites SQL at all — a script carrying its own
    envelope runs byte-for-byte in a disposable database (INV-SSOT-002), which
    is a better answer and removes the sharp edge. The CHECK survives the answer
    because the defect it finds is not about the harness, and because a property
    proved by reading every committed file is worth more than one proved only
    where a fixture happens to exercise it: this grades every `migration.sql`
    and every `rollback.sql` in the repository, including the ones no fixture
    runs. It needs no database, so it fails in `verify` in seconds rather than
    in the slow job that stands PostgreSQL up.
  */
  it("finds no transaction control beyond each script's own outer envelope", () => {
    const offenders: string[] = [];
    for (const name of migrationNames()) {
      for (const file of ["migration.sql", "rollback.sql"]) {
        const full = path.join(MIGRATIONS_DIR, name, file);
        if (!existsSync(full)) continue;
        // Test helper: the repo's own migrations directory joined with a name
        // read from that same directory listing; no user input.
        const leaked = transactionControlBeyondOuterEnvelope(
          readFileSync(full, "utf8"),
        );
        if (leaked.length > 0) {
          offenders.push(
            `${name}/${file}: ${leaked
              .map((statement) => JSON.stringify(statement.slice(0, 60)))
              .join(", ")}`,
          );
        }
      }
    }
    expect(
      offenders,
      `These scripts steer a transaction beyond their own outer BEGIN/COMMIT. PostgreSQL honours an inner COMMIT after warning about the nested BEGIN, so the script commits part of itself and a later failure cannot roll the rest back (#3369):\n\n${offenders.join(
        "\n\n",
      )}`,
    ).toEqual([]);
  });

  it("does not let a nested block comment hide an early commit", () => {
    const header = "/* outer /* inner */ still outer */";
    expect.soft(
      readOuterTransaction(`${header} BEGIN; SELECT 1; COMMIT;`).enveloped,
    ).toBe(true);
    const sql = `BEGIN; SELECT 1; ${header} COMMIT; SELECT 2; COMMIT;`;
    expect(transactionControlBeyondOuterEnvelope(sql)).toEqual(["COMMIT;"]);
  });

  it("reads through the operator header a rollback script opens with", () => {
    // The mutation that matters, pinned as a test rather than left to a comment:
    // an envelope behind a comment block must still be recognised AS an
    // envelope, or every rollback script in the repository reads as one long
    // leak and this whole check inverts into noise.
    const behindAHeader = [
      "-- Rollback for 20260101000000_example",
      "-- Operator: run inside the maintenance window.",
      "BEGIN;",
      'ALTER TABLE "Member" DROP COLUMN "example";',
      "COMMIT;",
      "",
    ].join("\n");
    expect(transactionControlBeyondOuterEnvelope(behindAHeader)).toEqual([]);

    const nested = [
      "-- Rollback for 20260101000000_example",
      "BEGIN;",
      'ALTER TABLE "Member" DROP COLUMN "example";',
      "COMMIT;",
      "BEGIN;",
      'ALTER TABLE "Member" DROP COLUMN "second";',
      "COMMIT;",
      "",
    ].join("\n");
    expect(transactionControlBeyondOuterEnvelope(nested).length).toBeGreaterThan(
      0,
    );

    // And a savepoint unwind is not transaction control: it leaves the
    // transaction open, which is an ordinary thing for a migration to do.
    const savepoint = [
      "BEGIN;",
      "SAVEPOINT before_repair;",
      'UPDATE "Member" SET "example" = NULL;',
      "ROLLBACK TO before_repair;",
      "COMMIT;",
      "",
    ].join("\n");
    expect(transactionControlBeyondOuterEnvelope(savepoint)).toEqual([]);
  });
});

describe("a new migration with several statements carries its own transaction (ALP-1227)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  /** A name that sorts after the cut-off, so the rule applies to it. */
  const NEW = "20991231000000_example";
  const missing = (...lines: string[]) =>
    migrationsMissingEnvelope([{ name: NEW, sql: `${lines.join("\n")}\n` }])
      .length === 1;

  const ADD_COLUMN = 'ALTER TABLE "Member" ADD COLUMN "example" TEXT;';
  const ADD_INDEX = 'CREATE INDEX "Member_example_idx" ON "Member"("example");';
  const REASON =
    "the new BookingStatus value is written by the UPDATE in this same file";

  it("finds no new migration that a failure could leave part applied", () => {
    const offenders = migrationsMissingEnvelope(
      migrationNames().map((name) => ({
        name,
        // The repo's own migrations directory, as above.
        sql: readFileSync(
          path.join(MIGRATIONS_DIR, name, "migration.sql"),
          "utf8",
        ),
      })),
    );
    expect(
      offenders,
      `These migrations hold more than one statement and no transaction of their own. Prisma commits the statements of most such files one at a time, so a lock timeout on a later one can leave the earlier ones in the database:\n\n${offenders.join(
        "\n",
      )}\n\nMake \`BEGIN;\` the first statement of migration.sql and \`COMMIT;\` the last. Only if PostgreSQL does not allow that, and the file cannot be split, put this line above the first statement, with a reason of at least ${ENVELOPE_EXCEPTION_MIN_REASON} characters on the same line:\n\n-- ${ENVELOPE_EXCEPTION_MARKER} <why PostgreSQL refuses it>\n\nSee docs/BLUE_GREEN_MIGRATION_POLICY.md, "One transaction per migration".`,
    ).toEqual([]);
  });

  it("exempts the cut-off and older migrations, and nothing newer", () => {
    // A cut-off naming no migration would be a typo that moves the line.
    expect(migrationNames()).toContain(ENVELOPE_RULE_CUT_OFF);
    const sql = `${ADD_COLUMN}\n${ADD_INDEX}\n`;
    expect(
      migrationsMissingEnvelope([
        { name: "20260101000000_older", sql },
        { name: ENVELOPE_RULE_CUT_OFF, sql },
        { name: NEW, sql },
      ]),
    ).toEqual([NEW]);
  });

  it("accepts an envelope, with or without a header, and a single statement", () => {
    expect(missing("BEGIN;", ADD_COLUMN, ADD_INDEX, "COMMIT;")).toBe(false);
    expect(
      missing("-- Why.", "BEGIN;", ADD_COLUMN, ADD_INDEX, "COMMIT;", "-- End."),
    ).toBe(false);
    expect(missing("-- AddColumn; one statement.", ADD_COLUMN)).toBe(false);
    expect(
      missing('DO $$ BEGIN PERFORM 1; PERFORM 2; END $$;'),
    ).toBe(false);
  });

  it("refuses several statements with no envelope, or with half of one", () => {
    expect(missing(ADD_COLUMN, ADD_INDEX)).toBe(true);
    expect(missing("BEGIN;", ADD_COLUMN, ADD_INDEX)).toBe(true);
    expect(missing(ADD_COLUMN, ADD_INDEX, "COMMIT;")).toBe(true);
    expect(missing(ADD_COLUMN, "BEGIN;", ADD_INDEX, "COMMIT;")).toBe(true);
  });

  it("does not take the words in a comment, a string or a DO block for an envelope", () => {
    expect(missing("-- BEGIN;", ADD_COLUMN, ADD_INDEX, "-- COMMIT;")).toBe(true);
    expect(missing("/* BEGIN; */", ADD_COLUMN, ADD_INDEX, "/* COMMIT; */")).toBe(
      true,
    );
    expect(missing("SELECT 'BEGIN;';", ADD_COLUMN, "SELECT 'x COMMIT;';")).toBe(
      true,
    );
    expect(missing("DO $$ BEGIN PERFORM 1; END $$;", ADD_COLUMN)).toBe(true);
    expect(missing("DO $$", "BEGIN;", "COMMIT;", "END $$;", ADD_COLUMN)).toBe(
      true,
    );
  });

  it("accepts an exception stated in the header with its reason, and nothing less", () => {
    const stated = `-- ${ENVELOPE_EXCEPTION_MARKER} ${REASON}`;
    expect(missing("-- Header.", stated, "", ADD_COLUMN, ADD_INDEX)).toBe(false);

    expect(
      missing(`-- ${ENVELOPE_EXCEPTION_MARKER}`, ADD_COLUMN, ADD_INDEX),
    ).toBe(true);
    // The line the failure message prints, pasted without a reason.
    expect(
      missing(
        `-- ${ENVELOPE_EXCEPTION_MARKER} <why PostgreSQL refuses it>`,
        ADD_COLUMN,
        ADD_INDEX,
      ),
    ).toBe(true);
    // Below the first statement, or in a string, it is not in the header.
    expect(missing(ADD_COLUMN, stated, ADD_INDEX)).toBe(true);
    expect(missing(`SELECT '`, stated, `';`, ADD_COLUMN)).toBe(true);
  });
});
