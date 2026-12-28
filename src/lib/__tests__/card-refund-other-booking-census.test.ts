import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { relativeSource, sourceFiles } from "@/lib/__tests__/support/booking-guest-night-writer-scan";
import { DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL } from "@/lib/card-refund-repair-copy";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #5268, census state 4: A DEAD CARD REFUND WHOSE BOOKING IS NOT ITS PAYMENT'S
 * (`lockDeadCardRefundRow`, `refusals.otherBooking`).
 *
 * A payment has one booking for life (`Payment.bookingId` is unique) and a
 * recovery row is given its booking and payment once, by the door that raises
 * it. The state needs a writer that moves a payment to another booking,
 * re-points a row afterwards, or raises a row for a booking that is not its
 * payment's. This census finds every such writer in the tree by AST:
 *
 * 1. nothing updates `Payment.bookingId`;
 * 2. nothing updates a recovery row's `bookingId` or `paymentId`, except the
 *    keyed creators' own upserts, which restate what they create;
 * 3. the creators are the reviewed list below, each handed its booking and
 *    payment by a caller that read them off one payment. A new creator fails
 *    here until it is reviewed and listed.
 *
 * So the guard stays, the sentence says it should not happen, and the written
 * repair's procedure C only reports such a row.
 */

type Site = { file: string; method: string; line: number; dataFields: string[] };

const WRITE = new Set(["create", "createMany", "update", "updateMany", "updateManyAndReturn", "upsert"]);

/** The property names an object literal sets, one level deep. A spread is reported as `...`. */
function fieldsOf(node: ts.Expression | undefined): string[] {
  if (!node) return [];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap((element) => fieldsOf(element));
  if (!ts.isObjectLiteralExpression(node)) return ["..."];
  return node.properties.map((property) =>
    ts.isSpreadAssignment(property) ? "..." : property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) ? property.name.text : "...",
  );
}

function argumentProperty(call: ts.CallExpression, name: string): ts.Expression | undefined {
  const argument = call.arguments[0];
  if (!argument || !ts.isObjectLiteralExpression(argument)) return undefined;
  for (const property of argument.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === name) return property.initializer;
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === name) return property.name;
  }
  return undefined;
}

/** Every write through one Prisma delegate, with the fields its written object sets. */
function writeSites(delegate: string): Site[] {
  const sites: Site[] = [];
  for (const file of sourceFiles()) {
    const code = readFileSync(file, "utf8");
    if (!code.includes(`.${delegate}.`)) continue;
    const source = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, /x$/.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const visit = (node: ts.Node): void => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        WRITE.has(node.expression.name.text) &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === delegate
      ) {
        const method = node.expression.name.text;
        // What an existing row is rewritten with: `data` for an update, `update` for an upsert. A create writes `data`/`create`.
        const written = method === "upsert" ? argumentProperty(node, "update") : argumentProperty(node, "data");
        sites.push({
          file: relativeSource(file),
          method,
          line: source.getLineAndCharacterOfPosition(node.getStart()).line + 1,
          dataFields: fieldsOf(written),
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return sites;
}

const isUpdate = (site: Site) => site.method !== "create" && site.method !== "createMany";

/**
 * Every place a recovery row is created, with the number of sites. Each is
 * handed `bookingId` and `paymentId` together by a caller holding one payment:
 * the keyed enqueues of `payment-recovery.ts`, a failed-later row (the
 * payment's own `bookingId`), a still-owed row (copied from the row its debt
 * came from: a part close, or a match undone after it closed) and an organiser
 * child's refund (the child booking and its own payment row). The demo seed writes fixture rows, never a live one.
 */
const REVIEWED_CREATORS: Record<string, number> = {
  "prisma/demo-seed.ts": 3,
  "src/lib/card-refund-failed-later-row.ts": 1,
  "src/lib/card-refund-still-owed-row.ts": 1,
  "src/lib/organiser-child-refund.ts": 1,
  "src/lib/payment-recovery.ts": 6,
};

describe("a card refund recorded against a different booking from its payment (#5268, `INV-PAY-169`)", () => {
  it("nothing moves a payment to another booking", () => {
    const updates = writeSites("payment").filter(isUpdate);
    expect(updates.length).toBeGreaterThan(20);
    const offenders = updates.filter((site) => site.dataFields.includes("bookingId"));
    expect(offenders, "A payment keeps its booking for life: a dead card refund reads the booking off its payment.").toEqual([]);
  }, CENSUS_TIMEOUT_MS);

  it("nothing re-points a recovery row except the keyed creators restating what they create", () => {
    const repointing = writeSites("paymentRecoveryOperation")
      .filter(isUpdate)
      .filter((site) => site.dataFields.includes("bookingId") || site.dataFields.includes("paymentId"));
    // The keyed enqueues of `payment-recovery.ts`: a repeat enqueue under the same idempotency key restates the
    // booking and payment it would create with. The key is built from the payment transaction or the booking
    // modification, each of which belongs to one payment.
    expect(repointing.map((site) => `${site.file}:${site.method}`).sort()).toEqual([
      "src/lib/payment-recovery.ts:updateMany",
      "src/lib/payment-recovery.ts:upsert",
      "src/lib/payment-recovery.ts:upsert",
      "src/lib/payment-recovery.ts:upsert",
    ]);
  }, CENSUS_TIMEOUT_MS);

  it("MUTATION: every creator of a recovery row is on the reviewed list", () => {
    const creators: Record<string, number> = {};
    for (const site of writeSites("paymentRecoveryOperation")) {
      if (site.method === "update" || site.method === "updateMany" || site.method === "updateManyAndReturn") continue;
      creators[site.file] = (creators[site.file] ?? 0) + 1;
    }
    expect(
      creators,
      "A new creator of a recovery row: check it is handed the booking and the payment off one payment, then list it here.",
    ).toEqual(REVIEWED_CREATORS);
  }, CENSUS_TIMEOUT_MS);

  it("the refusal says it should not happen and sends a developer to the report-only procedure", () => {
    expect(DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL).toMatch(/which should not happen, so nothing was changed\. Ask a developer to follow procedure C of /);
  });
});
