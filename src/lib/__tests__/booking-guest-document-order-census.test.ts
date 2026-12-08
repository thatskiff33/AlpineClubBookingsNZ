/**
 * EVERY GUEST READ THAT BUILDS A DOCUMENT'S LINES USES ONE ORDER.
 *
 * `BOOKING_GUESTS_IN_DOCUMENT_ORDER` is `createdAt`, then `id` (#2266 MED-4).
 * `createdAt` alone is not an order: guests written in one transaction tie,
 * and PostgreSQL returns the tie in heap order. The primary invoice shares
 * the journal's GST across lines in that order, so a different order moves a
 * cent of GST between lines.
 *
 * This walks the non-test tree. A `guests` relation on a `booking.find*`
 * (or a `bookingGuest.findMany`) must use the constant when the function is
 * one of `DOCUMENT_LINE_READS`, or when that function calls a line builder
 * (`buildInvoiceLineItems`, `buildPrimaryInvoiceLines`, `buildGuestInvoiceLines`,
 * `buildBookingInvoiceData`, `planBookingInvoiceLines`). A read in another
 * function than the builder is named in `DOCUMENT_LINE_READS`; a new one there
 * fails until it is named. Any other order, or none, fails. There is no
 * exemption list: a read whose consumer cannot depend on order is not a
 * document-line read and is not named here.
 *
 * The check is the read, not the constant's text. A file that mentions the
 * constant once and also includes guests without ordering fails.
 *
 * `pnpm run test:related` CANNOT SELECT THIS FILE when a reader does not
 * import the order module. The order module is imported below. Run it by name
 * with `pnpm run test:named`.
 *
 * ## What it cannot see
 *
 * - A read through an aliased delegate (`const rows = tx.bookingGuest`).
 * - Guests nested under another booking (`linkedBookings`, a joiner's
 *   `booking`). Those do not become this booking's document lines.
 * - `guests: true` on `booking.update`, which returns rows already written.
 *   The batch door's update is read only as `updatedBooking.guests.length`.
 */
import { readFileSync } from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";

import { BOOKING_GUESTS_IN_DOCUMENT_ORDER } from "@/lib/booking-guest-document-order";
import { GROUP_INVOICE_CHILDREN_IN_DOCUMENT_ORDER } from "@/lib/xero-group-settlement-invoice-children";
import { relativeSource, sourceFiles } from "@/lib/__tests__/support/booking-guest-night-writer-scan";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ORDER_NAME = "BOOKING_GUESTS_IN_DOCUMENT_ORDER";
const LINE_BUILDERS = new Set([
  "buildInvoiceLineItems",
  "buildPrimaryInvoiceLines",
  "buildGuestInvoiceLines",
  "buildBookingInvoiceData",
  "planBookingInvoiceLines",
]);
const FIND_METHODS = new Set(["findMany", "findFirst", "findFirstOrThrow", "findUnique", "findUniqueOrThrow"]);
const RELATION_KEYS = new Set(["select", "include", "where", "orderBy", "take"]);

/**
 * Functions whose guests become a document's lines even though the builder
 * is called from somewhere else, plus the readers that already agreed on
 * this order (the edit door, the modify quote, the booking page).
 */
const DOCUMENT_LINE_READS = new Set([
  "src/lib/xero-primary-invoice-read.ts > readBookingForPrimaryInvoice",
  "src/lib/xero-booking-invoices.ts > updateXeroBookingInvoiceForBooking",
  "src/lib/xero-group-settlement-invoice-lines.ts > buildGroupSettlementInvoiceLines",
  "src/lib/xero-modification-line-items.ts > loadModificationDocumentCodingContext",
  "src/lib/booking-batch-modification-service.ts > modifyBookingBatch",
  "src/app/api/bookings/[id]/modify-quote/route.ts > POST",
  "src/app/(authenticated)/bookings/[id]/_lib/load-booking-detail.ts > loadBookingDetail",
]);

const CHILD_READERS: ReadonlyArray<readonly [string, string]> = [
  ["src/lib/xero-group-settlement-invoice-lines.ts", "the combined invoice's lines"],
  ["src/lib/member-money/internal/combined-group-invoice-manifest.ts", "the manifest's fallback when a stored request names no children"],
];

type Order = "document" | "other" | "none" | "unreadable";
type Site = { key: string; order: Order; line: number };

function source(file: string): string {
  return stripComments(readFileSync(file, "utf8"));
}

function property(object: ts.ObjectLiteralExpression, name: string): ts.PropertyAssignment | undefined {
  return object.properties.find(
    (candidate): candidate is ts.PropertyAssignment =>
      ts.isPropertyAssignment(candidate) && candidate.name.getText() === name,
  );
}

function siteName(node: ts.Node): string {
  let moduleConst: string | null = null;
  for (let current = node.parent; current; current = current.parent) {
    if ((ts.isFunctionDeclaration(current) || ts.isMethodDeclaration(current)) && current.name) {
      return current.name.getText();
    }
    if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isVariableDeclaration(current.parent)) {
      return current.parent.name.getText();
    }
    if (ts.isVariableDeclaration(current) && moduleConst === null) moduleConst = current.name.getText();
  }
  return moduleConst ?? "<module>";
}

function isDocumentOrder(expression: ts.Expression): boolean {
  let initializer = expression;
  while (ts.isAsExpression(initializer) || ts.isSatisfiesExpression(initializer) || ts.isParenthesizedExpression(initializer)) {
    initializer = initializer.expression;
  }
  if (ts.isIdentifier(initializer)) return initializer.text === ORDER_NAME;
  if (ts.isArrayLiteralExpression(initializer) && initializer.elements.length === 1) {
    const [element] = initializer.elements;
    return Boolean(element && ts.isSpreadElement(element) && ts.isIdentifier(element.expression) && element.expression.text === ORDER_NAME);
  }
  return false;
}

function classifyOrderBy(object: ts.ObjectLiteralExpression): Order {
  if (object.properties.some((candidate) => ts.isShorthandPropertyAssignment(candidate) && candidate.name.text === "orderBy")) {
    return "unreadable";
  }
  const orderBy = property(object, "orderBy");
  if (!orderBy) {
    return object.properties.some((candidate) => ts.isSpreadAssignment(candidate)) ? "unreadable" : "none";
  }
  return isDocumentOrder(orderBy.initializer) ? "document" : "other";
}

function isBookingFind(call: ts.CallExpression): boolean {
  const expression = call.expression;
  if (!ts.isPropertyAccessExpression(expression) || !FIND_METHODS.has(expression.name.text)) return false;
  const receiver = expression.expression;
  return ts.isPropertyAccessExpression(receiver) && receiver.name.text === "booking";
}

/** A `guests` property of the include/select passed to `booking.find*`, not one nested under another booking. */
function isRootBookingGuests(node: ts.PropertyAssignment): boolean {
  const includeObject = node.parent;
  if (!ts.isObjectLiteralExpression(includeObject)) return false;
  const includeProperty = includeObject.parent;
  if (!ts.isPropertyAssignment(includeProperty)) return false;
  const includeName = includeProperty.name.getText();
  if (includeName !== "include" && includeName !== "select") return false;
  const query = includeProperty.parent;
  if (!ts.isObjectLiteralExpression(query)) return false;
  const call = query.parent;
  return ts.isCallExpression(call) && isBookingFind(call);
}

function calledName(node: ts.CallExpression): string | null {
  if (ts.isIdentifier(node.expression)) return node.expression.text;
  if (ts.isPropertyAccessExpression(node.expression)) return node.expression.name.text;
  return null;
}

function scanFile(file: string, code: string): { sites: Site[]; builders: Set<string> } {
  const sites: Site[] = [];
  const builders = new Set<string>();
  if (!code.includes("guests") && !code.includes("bookingGuest")) return { sites, builders };
  const sourceFile = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const keyOf = (node: ts.Node) => `${relativeSource(file)} > ${siteName(node)}`;
  const lineOf = (node: ts.Node) => sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
  const walk = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const name = calledName(node);
      if (name && LINE_BUILDERS.has(name)) builders.add(keyOf(node));
      if (
        name &&
        FIND_METHODS.has(name) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === "bookingGuest"
      ) {
        const query = node.arguments[0];
        sites.push({
          key: keyOf(node),
          order: query && ts.isObjectLiteralExpression(query) ? classifyOrderBy(query) : "unreadable",
          line: lineOf(node),
        });
      }
    }
    if (ts.isPropertyAssignment(node) && node.name.getText() === "guests" && isRootBookingGuests(node)) {
      const initializer = node.initializer;
      let order: Order = "unreadable";
      if (initializer.kind === ts.SyntaxKind.TrueKeyword) order = "none";
      else if (ts.isObjectLiteralExpression(initializer) && initializer.properties.some((candidate) => candidate.name !== undefined && RELATION_KEYS.has(candidate.name.getText()))) {
        order = classifyOrderBy(initializer);
      } else if (ts.isObjectLiteralExpression(initializer)) {
        order = classifyOrderBy(initializer);
      }
      sites.push({ key: keyOf(node), order, line: lineOf(node) });
    }
    ts.forEachChild(node, walk);
  };
  walk(sourceFile);
  return { sites, builders };
}

function scanTree(): { sites: Site[]; builders: Set<string> } {
  const sites: Site[] = [];
  const builders = new Set<string>();
  for (const file of sourceFiles()) {
    const found = scanFile(file, readFileSync(file, "utf8"));
    sites.push(...found.sites);
    for (const builder of found.builders) builders.add(builder);
  }
  sites.sort((a, b) => a.key.localeCompare(b.key) || a.line - b.line);
  return { sites, builders };
}

describe("booking guest document order", () => {
  it("is createdAt, then id", () => {
    expect(BOOKING_GUESTS_IN_DOCUMENT_ORDER).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
  });

  it("orders every guest read that builds a document's lines", { timeout: CENSUS_TIMEOUT_MS }, () => {
    const { sites, builders } = scanTree();
    const required = new Set([...DOCUMENT_LINE_READS, ...builders]);
    const issues: string[] = [];
    for (const key of DOCUMENT_LINE_READS) {
      if (!sites.some((site) => site.key === key)) issues.push(`no guest read in ${key}`);
    }
    for (const site of sites) {
      if (!required.has(site.key)) continue;
      if (site.order !== "document") issues.push(`${site.key}:${site.line} orders guests ${site.order}`);
    }
    expect(issues).toEqual([]);
  });

  it("lists a combined invoice's children by id, in both the lines and the manifest fallback", () => {
    expect(GROUP_INVOICE_CHILDREN_IN_DOCUMENT_ORDER).toEqual({ id: "asc" });
    for (const [file, why] of CHILD_READERS) {
      expect(source(file), `${file} (${why})`).toContain("GROUP_INVOICE_CHILDREN_IN_DOCUMENT_ORDER");
    }
  });
});
