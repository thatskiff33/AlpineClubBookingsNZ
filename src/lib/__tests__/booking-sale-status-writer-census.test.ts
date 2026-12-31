/**
 * #4628 (Ledger M3c): EVERY WRITER THAT SETS A BOOKING PAID OR CANCELLED IS
 * CLASSIFIED. A PAID is a booking's confirmation and a CANCELLED is its
 * cancellation: each either posts its member-money journal event (R01 or the
 * confirmation bridge, R04) or is not a sale. This census reads every non-test
 * source file under `src/` and `scripts/` and finds each Prisma write to a
 * booking (`<client>.booking.create|createMany|update|updateMany|upsert`) that
 * sets `status` to PAID or CANCELLED, sets it to anything computed, or hands
 * over a payload or spread it cannot read. Each must be listed below, by file,
 * value and count; a new one fails until someone decides which it is. A raw
 * SQL `UPDATE "Booking"` that sets the status is refused outright.
 *
 * `POSTS` names the posting call, and the census holds EACH write under that
 * entry to it, per write call (#4928): the write's own enclosing function (its
 * nearest function-like ancestor) must call it by name, at least once per such
 * write it holds. A call elsewhere in the file, in a sibling function, in a
 * closure nested under the write's function, or inside a helper the function
 * calls does not count; a failure names the write's `file:line`. A writer that
 * posts through a helper names that helper as its `call`, reviewed with the
 * entry (group cancel and group settle do, each helper a poster in its own
 * right); there is no exception list. The pairing is by function, not by
 * branch: a computed-status site whose post runs only on its PAID branch
 * passes, as does a function whose calls sit on paths its writes are not on.
 * So it proves no function has fewer posts than writes; it does not prove
 * every run of a write posts.
 *
 * There is no third kind for a sale that posts nothing:
 * #4660 made the credit-covered create and the pay-step credit settle post,
 * and #4738 the zero-price doors (draft, waitlist offer, pending-guest and
 * cron confirms, officer force-confirm). A new writer must post or be shown
 * not to be a sale. Seeds under `prisma/` are
 * fixtures, not doors, and are not read.
 *
 * ALP-1039 (`INV-PAY-159`): each write that can make a booking PAID is held
 * the same way, per write and in its own function, to the call that writes or
 * holds the booking's Payment row (`PAID_PAYMENT_ROW`), so the cash-cover
 * reader never meets a paid booking with no row.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { RELEASE_ADMIN_CAPACITY_HOLD_UPDATE, RELEASE_WHOLE_LODGE_HOLD_UPDATE } from "@/lib/booking-status";
import { compareOrdinal } from "@/lib/ordinal-order";
import { CLEARED_WAITLIST_OFFER } from "@/lib/waitlist-offer-fields";
import { callsInOwnBody, delegateCallsInOwnBody, enclosingFunction } from "./support/function-scope";
import { productionSourceFiles } from "./support/prisma-delegate-read-scan";
import { type SingleFileProgram, singleFileProgram } from "./support/single-file-program";
import { stripComments } from "./support/strip-comments";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

const ROOT = process.cwd();
const WRITE_METHODS = new Set(["create", "createMany", "update", "updateMany", "upsert"]);
const SALE_STATUSES = new Set(["PAID", "CANCELLED"]);

type Classification =
  | { kind: "POSTS"; call: string; why: string }
  | { kind: "NOT_A_SALE"; why: string }
  | { kind: "NO_SALE_STATUS"; why: string };

/**
 * A site, as `file|value|count`: value is PAID, CANCELLED, or `computed:<expr>{…}`,
 * `payload:<expr>{…}` or `spread:<expr>{…}` with the status values its content
 * can reach. A non-literal site proven to reach only other statuses is not listed.
 */
const REVIEWED: Record<string, Classification> = {
  // --- PAID: a confirmation ---
  "src/lib/payment-reconciliation.ts|PAID|1": { kind: "POSTS", call: "postBookingConfirmationLedgerLines", why: "the settle: R01, or the bridge to a binding R01" },
  "src/lib/xero-inbound/invoice-paid-effects.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "the Xero receipt confirms the booking and links its binding R01 (#4628)" },
  "src/lib/school-booking-request.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "a credit-settled request approval" },
  "src/lib/group-settlement.ts|PAID|1": { kind: "POSTS", call: "postGroupSettlementLedgerLines", why: "a group settle confirms each organiser-settled child" },
  "src/lib/booking-create.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "a $0 or fully credit-covered create confirms (#4660)" },
  "src/lib/booking-credit-election.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "a fully credit-covered pay-step settle confirms (#4660)" },
  "src/app/api/admin/bookings/[id]/confirm-pending-guests/route.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "an officer confirms a $0 pending booking (#4738)" },
  "src/app/api/bookings/[id]/confirm-draft/route.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "a $0 draft confirms (#4738)" },
  "src/app/api/bookings/[id]/waitlist-confirm/route.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "a $0 waitlist offer confirms (#4738)" },
  "src/lib/booking-import/write.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "an imported free stay confirms (#5005); a paid one settles through the settle" },
  "src/lib/waitlist-review-approval.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "an officer approves a waitlist stay with nothing left to pay (ALP-1269)" },
  "src/lib/cron-confirm-pending.ts|PAID|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "the cron confirms a $0 provisional booking (#4738)" },
  // --- CANCELLED: a cancellation ---
  "src/lib/booking-cancel.ts|CANCELLED|5": { kind: "POSTS", call: "postCancellationLedgerLines", why: "every cancel path: R04, pending or confirmed" },
  "src/lib/cron-confirm-pending.ts|CANCELLED|3": { kind: "POSTS", call: "postCancellationLedgerLines", why: "capacity bump and hold-ended cancels" },
  "src/lib/internet-banking-payment-cron.ts|CANCELLED|1": { kind: "POSTS", call: "postCancellationLedgerLines", why: "bank-transfer hold expiry: the pending charge's R04" },
  "src/lib/payment-reconciliation.ts|CANCELLED|1": { kind: "POSTS", call: "postCancellationLedgerLines", why: "the settle's capacity void" },
  "src/lib/xero-inbound/invoice-paid-effects.ts|CANCELLED|1": { kind: "POSTS", call: "postCancellationLedgerLines", why: "a late receipt's capacity cancel" },
  "src/lib/group-cancel.ts|CANCELLED|1": { kind: "POSTS", call: "postGroupCancelChildLedgerLines", why: "group cancel, through the cancellation poster per child" },
  "src/lib/booking-request-quotes.ts|CANCELLED|1": { kind: "NOT_A_SALE", why: "a quote, never bound" },
  "src/lib/cron-quote-expiry-reminders.ts|CANCELLED|2": { kind: "NOT_A_SALE", why: "expired quotes, never bound" },
  "src/lib/cron-waitlist.ts|CANCELLED|1": { kind: "NOT_A_SALE", why: "waitlist entries, which hold no charge" },
  "src/lib/cron-group-settlement-reaper.ts|CANCELLED|1": { kind: "NOT_A_SALE", why: "organiser-settled children whose group never settled: none was bound" },
  "src/lib/waitlist-cross-lodge.ts|CANCELLED|2": { kind: "NOT_A_SALE", why: "an expired offer, and the card-priced replacement undone on price drift" },
  "src/app/api/admin/bookings/[id]/review/route.ts|CANCELLED|1": { kind: "NOT_A_SALE", why: "a rejected legacy draft" },
  // --- computed statuses, keyed by every value the census sees each take (`?`: one it cannot read) ---
  "src/lib/booking-date-modification-service.ts|computed:newStatus{?,PAID,PAYMENT_PENDING}|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "the zero-dollar auto-pay confirms; otherwise PAYMENT_PENDING or unchanged" },
  "src/lib/booking-date-modification-service.ts|computed:newStatus{?,PAYMENT_PENDING}|1": { kind: "NO_SALE_STATUS", why: "the admin date shift: unchanged, or PAYMENT_PENDING" },
  "src/lib/booking-batch-modification-service.ts|computed:lifecycle.newStatus{?}|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "the zero-dollar auto-pay confirms" },
  "src/lib/booking-guest-acceptance-reprice.ts|computed:lifecycle.newStatus{?}|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "the zero-dollar auto-pay confirms" },
  "src/lib/booking-guest-removal-service.ts|computed:lifecycle.newStatus{?}|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "the zero-dollar auto-pay confirms" },
  "src/app/api/admin/bookings/[id]/force-confirm/route.ts|computed:nextStatus{AWAITING_REVIEW,PAID,PAYMENT_PENDING}|1": { kind: "POSTS", call: "postStoredBookingConfirmationLedgerLines", why: "PAID only for a $0 booking, which confirms (#4738); otherwise AWAITING_REVIEW or PAYMENT_PENDING" },
  "src/app/api/bookings/[id]/guests/route.ts|computed:holdAdjustedStatus{?,PAYMENT_PENDING}|1": { kind: "NO_SALE_STATUS", why: "unchanged, or PENDING to PAYMENT_PENDING" },
  // `supervisionReviewData` and `newBookingReviewData` name the review columns one by one, so no status can ride along (ALP-1353).
  "src/app/api/bookings/[id]/guests/route.ts|spread:await settledSupervisionReviewData(tx, booking, reviewFields, booking.guests){?}|1": { kind: "NO_SALE_STATUS", why: "the same write's review columns from resolveGuestAddReviewFields (pinned by awaiting-review-release-one-writer.test.ts)" },
  "src/lib/adult-supervision-party.ts|payload:supervisionReviewData(update){?}|1": { kind: "NO_SALE_STATUS", why: "the other half of a split booking: its review columns alone" },
  "src/lib/booking-batch-modification-service.ts|spread:reviewColumns{?}|1": { kind: "NO_SALE_STATUS", why: "the batch edit's review columns" },
  "src/lib/booking-date-modification-service.ts|spread:supervisionReviewData(reviewUpdate){?}|2": { kind: "NO_SALE_STATUS", why: "the date change's and the shift's review columns" },
  "src/lib/booking-guest-removal-service.ts|spread:supervisionReviewData(reviewUpdate){?}|1": { kind: "NO_SALE_STATUS", why: "the removal's review columns" },
  "src/lib/booking-create.ts|spread:newBookingReviewData(review){?}|2": { kind: "NO_SALE_STATUS", why: "a new draft's and a new waitlist entry's review columns" },
  "src/lib/booking-create.ts|spread:newBookingReviewData(primaryReview){?}|1": { kind: "NO_SALE_STATUS", why: "a new booking's review columns" },
  "src/lib/booking-create.ts|spread:newBookingReviewData(childReview){?}|1": { kind: "NO_SALE_STATUS", why: "its other half's review columns" },
  "src/lib/booking-create.ts|computed:effectiveStatus{?,AWAITING_REVIEW,CONFIRMED,PAYMENT_PENDING,PENDING}|1": { kind: "NO_SALE_STATUS", why: "AWAITING_REVIEW or the requested PENDING, PAYMENT_PENDING or CONFIRMED" },
  "src/lib/booking-create.ts|computed:placement.status{?}|1": { kind: "NO_SALE_STATUS", why: "`placeNewDraft` (ALP-1283): DRAFT, or AWAITING_REVIEW when the lodge has room" },
  "src/app/api/admin/bookings/[id]/force-confirm/route.ts|spread:reviewPark{?}|1": { kind: "NO_SALE_STATUS", why: "the review columns of `waitlistConfirmReviewPark` (ALP-1269), never a status" },
  "src/lib/waitlist.ts|payload:updateData{?,AWAITING_REVIEW,PAYMENT_PENDING,PENDING}|1": { kind: "NO_SALE_STATUS", why: "a member's waitlist accept: it waits for payment, a hold's end or an officer, and spreads the same review columns" },
  "src/lib/waitlist-nights-left.ts|spread:await shortenedStayColumns(tx, candidate, stay, format){?}|1": { kind: "NO_SALE_STATUS", why: "the nights left of a waitlist entry (ALP-1269): its dates and review columns, never its status" },
  "src/lib/waitlist-nights-left.ts|spread:await shortenedStayColumns(tx, entry, stay, format){?}|1": { kind: "NO_SALE_STATUS", why: "the same columns, for an entry offered at another lodge" },
  "src/lib/payment-reconciliation.ts|computed:restoredStatus{?,PAYMENT_PENDING}|1": { kind: "NO_SALE_STATUS", why: "a mark-paid reversal restores the unpaid status" },
};

/**
 * ALP-1039 (`INV-PAY-159`): EVERY WRITE THAT CAN MAKE A BOOKING PAID HAS ITS
 * PAYMENT ROW. The cash-cover reader decides "covered" from the booking's one
 * Payment row and its ledger credit; a PAID booking with no row and no credit
 * would read as owing its whole worth, and the narrative would ask a member
 * whose booking says paid for the balance. No writer leaves that shape: each
 * PAID-reaching entry in REVIEWED (`paidReachingEntries`) names here
 * the call that writes or already holds the booking's Payment row, held per
 * write in the write's own function exactly as the post is. `<model>.<method>`
 * is a Prisma delegate call on the payment (`tx.payment.upsert`); a bare name
 * is a helper, itself checked below to write the row. A Xero bank receipt
 * reaches its booking through the Payment it settles: its pairing is that
 * row's locked re-read, which throws when the row is gone. Like the post, the
 * pairing is per function, not per branch: a row call on one path passes for
 * a write on another (school-booking-request.ts has one in each arm). A
 * row-before-write order is not required either: several writers claim PAID
 * first and write the row only after a won claim (waitlist-confirm, #2623).
 */
const PAID_PAYMENT_ROW: Record<string, string> = {
  "src/lib/payment-reconciliation.ts|PAID|1": "payment.upsert",
  "src/lib/xero-inbound/invoice-paid-effects.ts|PAID|1": "payment.findUnique",
  "src/lib/school-booking-request.ts|PAID|1": "payment.create",
  "src/lib/group-settlement.ts|PAID|1": "payment.upsert",
  "src/lib/booking-create.ts|PAID|1": "createZeroPriceConfirmationPayment",
  "src/lib/booking-credit-election.ts|PAID|1": "payment.upsert",
  "src/app/api/admin/bookings/[id]/confirm-pending-guests/route.ts|PAID|1": "writeZeroWorthConfirmPayment",
  "src/app/api/bookings/[id]/confirm-draft/route.ts|PAID|1": "payment.create",
  "src/app/api/bookings/[id]/waitlist-confirm/route.ts|PAID|1": "payment.create",
  "src/lib/booking-import/write.ts|PAID|1": "createZeroPriceConfirmationPayment",
  "src/lib/waitlist-review-approval.ts|PAID|1": "applyLifecycleTransitions",
  "src/lib/cron-confirm-pending.ts|PAID|1": "writeZeroWorthConfirmPayment",
  "src/lib/booking-date-modification-service.ts|computed:newStatus{?,PAID,PAYMENT_PENDING}|1": "payment.upsert",
  "src/lib/booking-batch-modification-service.ts|computed:lifecycle.newStatus{?}|1": "applyLifecycleTransitions",
  "src/lib/booking-guest-acceptance-reprice.ts|computed:lifecycle.newStatus{?}|1": "applyLifecycleTransitions",
  "src/lib/booking-guest-removal-service.ts|computed:lifecycle.newStatus{?}|1": "applyLifecycleTransitions",
  "src/app/api/admin/bookings/[id]/force-confirm/route.ts|computed:nextStatus{AWAITING_REVIEW,PAID,PAYMENT_PENDING}|1": "payment.upsert",
};

/** Each helper a PAID_PAYMENT_ROW entry names, and the file whose function of that name writes the row. */
const PAYMENT_ROW_HELPERS: Record<string, { file: string; call: string }> = {
  createZeroPriceConfirmationPayment: { file: "src/lib/booking-zero-price-payment.ts", call: "payment.create" },
  writeZeroWorthConfirmPayment: { file: "src/lib/zero-worth-confirm-payment.ts", call: "payment.upsert" },
  // Its $0 auto-pay, the only branch that returns a new PAID, upserts the $0 row.
  applyLifecycleTransitions: { file: "src/lib/booking-modify-settlement.ts", call: "payment.upsert" },
};

/** How often `scope` itself makes `call`: a helper by name, or a `<model>.<method>` delegate call. */
function paymentRowCallsInOwnBody(scope: ts.Node, call: string): number {
  const [model, method] = call.split(".");
  return method === undefined || model === undefined ? callsInOwnBody(scope, call) : delegateCallsInOwnBody(scope, model, method);
}

/** Spreads of an imported constant, checked here to hold no `status` at all. */
const STATUS_FREE_CONSTANTS: Record<string, object> = {
  CLEARED_WAITLIST_OFFER,
  RELEASE_ADMIN_CAPACITY_HOLD_UPDATE,
  RELEASE_WHOLE_LODGE_HOLD_UPDATE,
};

const unwrap = (node: ts.Expression): ts.Expression =>
  (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) ? unwrap(node.expression) : node);

/** The BookingStatus a literal names (`BookingStatus.PAID`, `"PAID"`), or null for anything computed. */
function literalStatus(node: ts.Expression): string | null {
  const value = unwrap(node);
  if (ts.isStringLiteralLike(value)) return value.text;
  if (ts.isPropertyAccessExpression(value) && ts.isIdentifier(value.expression) && value.expression.text === "BookingStatus") return value.name.text;
  return null;
}

/**
 * WHAT A NON-LITERAL SITE CAN WRITE, BY CONTENT, FAILING CLOSED (#4659 review,
 * concurrency-4 and the delta lens d-1 to d-4). A site whose status is
 * computed, or whose payload, spread or whole write arguments are a name, is
 * keyed by the name AND the set of status values it can take: every value
 * assigned to that one binding (resolved by symbol, so a shadowing or unrelated
 * declaration of the same name supplies nothing), followed through names to a
 * fixed depth. Anything the scanner cannot fully read adds `?`, which keeps the
 * site listed: a binding made by a parameter, a destructuring, an import, a
 * for-of/for-in variable or a catch clause; a value that is not a literal, a
 * name or a conditional of those; and, for an object, the name passed to any
 * call (`Object.assign`, a helper), written through a computed key, or
 * deleted from. `??` and `||` read both operands; only `&&` may drop its left.
 * A site proven to reach only other statuses (or none) is not a PAID/CANCELLED
 * writer and needs no entry; one that can reach a sale status or `?` is listed.
 */
const MAX_DEPTH = 3;

interface Scanned {
  source: ts.SourceFile;
  checker: ts.TypeChecker;
  /** The booking write being judged: its own use of a name is not a mutation of it. */
  site?: ts.Node;
}

/** One file bound on its own (no lib, no imports resolved): enough for local symbols, never for types. */
function bind(text: string, file: string): SingleFileProgram {
  return singleFileProgram(file.endsWith(".tsx") ? "/scan.tsx" : "/scan.ts", text);
}

const UNKNOWN = ["?"];

/** How a binding came to exist: a declaration the scanner can follow, or one whose value it cannot know. */
function bindingIsOpaque(declaration: ts.Declaration): boolean {
  if (ts.isParameter(declaration) || ts.isBindingElement(declaration)) return true;
  if (ts.isImportSpecifier(declaration) || ts.isImportClause(declaration) || ts.isNamespaceImport(declaration) || ts.isImportEqualsDeclaration(declaration)) return true;
  if (ts.isVariableDeclaration(declaration)) {
    if (!ts.isIdentifier(declaration.name)) return true;
    const list = declaration.parent;
    if (ts.isCatchClause(list)) return true;
    const statement = list?.parent;
    if (statement && (ts.isForOfStatement(statement) || ts.isForInStatement(statement))) return true;
    return false;
  }
  // A function, class or enum declaration is no status value either.
  return true;
}

/** The binding a name refers to; a shorthand `{ data }` names the variable, not the property. */
function symbolOf(identifier: ts.Identifier, scanned: Scanned): ts.Symbol | undefined {
  return ts.isShorthandPropertyAssignment(identifier.parent) && identifier.parent.name === identifier
    ? scanned.checker.getShorthandAssignmentValueSymbol(identifier.parent)
    : scanned.checker.getSymbolAtLocation(identifier);
}

/** Every reference to the symbol in the file, by symbol identity (shorthand uses included). */
function referencesTo(symbol: ts.Symbol, scanned: Scanned): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && node.text === symbol.name && symbolOf(node, scanned) === symbol) found.push(node);
    ts.forEachChild(node, visit);
  };
  visit(scanned.source);
  return found;
}

const within = (node: ts.Node, ancestor: ts.Node | undefined): boolean => {
  for (let current: ts.Node | undefined = node; current; current = current.parent) if (current === ancestor) return true;
  return false;
};

const isAssignmentOperator = (kind: ts.SyntaxKind) =>
  kind === ts.SyntaxKind.EqualsToken || kind === ts.SyntaxKind.QuestionQuestionEqualsToken || kind === ts.SyntaxKind.BarBarEqualsToken
  || kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken;

/** The values written to a binding and, for an object, what else touches it. */
interface BindingUse {
  assigned: ts.Expression[];
  statusWrites: ts.Expression[];
  opaque: boolean;
  objectOpaque: boolean;
}

function bindingUse(identifier: ts.Identifier, scanned: Scanned): BindingUse | null {
  const symbol = symbolOf(identifier, scanned);
  if (!symbol || !symbol.declarations || symbol.declarations.length === 0) return null;
  const use: BindingUse = { assigned: [], statusWrites: [], opaque: false, objectOpaque: false };
  for (const declaration of symbol.declarations) {
    if (bindingIsOpaque(declaration)) use.opaque = true;
    else if (ts.isVariableDeclaration(declaration) && declaration.initializer) use.assigned.push(declaration.initializer);
  }
  for (const reference of referencesTo(symbol, scanned)) {
    let node: ts.Node = reference;
    while (ts.isParenthesizedExpression(node.parent) || ts.isAsExpression(node.parent) || ts.isSatisfiesExpression(node.parent) || ts.isNonNullExpression(node.parent)) node = node.parent;
    const parent = node.parent;
    if (ts.isBinaryExpression(parent) && parent.left === node && isAssignmentOperator(parent.operatorToken.kind)) {
      use.assigned.push(parent.right);
      continue;
    }
    // A member write: `name.status = …`, `name["status"] = …`; any computed key is unknown.
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === node) {
      const outer = parent.parent;
      const written = ts.isBinaryExpression(outer) && outer.left === parent && isAssignmentOperator(outer.operatorToken.kind);
      const deleted = ts.isDeleteExpression(outer);
      if (written || deleted) {
        const key = ts.isPropertyAccessExpression(parent) ? parent.name.text
          : ts.isStringLiteralLike(parent.argumentExpression) ? parent.argumentExpression.text : null;
        if (key === null || deleted) use.objectOpaque = true;
        else if (key === "status") use.statusWrites.push((outer as ts.BinaryExpression).right);
      }
      continue;
    }
    // The declaration's own name, a spread (which copies, never aliases), and the write being judged, are not escapes.
    if (ts.isVariableDeclaration(parent) && parent.name === node) continue;
    if (ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)) continue;
    if (within(node, scanned.site)) continue;
    // Any other use hands the object on: to a call (`Object.assign`, a helper), into
    // another object or array, to another name. It may come back mutated: unknown.
    use.objectOpaque = true;
  }
  return use;
}

/** Each status value an expression can evaluate to. */
function statusValues(node: ts.Expression, scanned: Scanned, depth: number): string[] {
  const value = unwrap(node);
  const literal = literalStatus(value);
  if (literal !== null) return [literal];
  if (ts.isConditionalExpression(value)) return [...statusValues(value.whenTrue, scanned, depth), ...statusValues(value.whenFalse, scanned, depth)];
  if (ts.isBinaryExpression(value) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)) {
    return [...statusValues(value.left, scanned, depth), ...statusValues(value.right, scanned, depth)];
  }
  if (ts.isIdentifier(value) && depth < MAX_DEPTH) {
    const use = bindingUse(value, scanned);
    if (!use) return UNKNOWN;
    return [...(use.opaque ? UNKNOWN : []), ...use.assigned.flatMap((expression) => statusValues(expression, scanned, depth + 1))];
  }
  return UNKNOWN;
}

/** Every `status` an object expression (or a name for one) can carry. */
function objectStatusValues(node: ts.Expression, scanned: Scanned, depth: number): string[] {
  const value = unwrap(node);
  if (ts.isObjectLiteralExpression(value)) {
    return value.properties.flatMap((property) => {
      if (ts.isPropertyAssignment(property)) {
        if (ts.isComputedPropertyName(property.name)) return UNKNOWN;
        return property.name.getText(scanned.source).replace(/^["']|["']$/g, "") === "status" ? statusValues(property.initializer, scanned, depth) : [];
      }
      if (ts.isShorthandPropertyAssignment(property)) return property.name.text === "status" ? statusValues(property.name, scanned, depth) : [];
      if (ts.isSpreadAssignment(property)) return objectStatusValues(property.expression, scanned, depth);
      return [];
    });
  }
  if (ts.isConditionalExpression(value)) return [...objectStatusValues(value.whenTrue, scanned, depth), ...objectStatusValues(value.whenFalse, scanned, depth)];
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return objectStatusValues(value.right, scanned, depth);
  if (ts.isBinaryExpression(value) && [ts.SyntaxKind.BarBarToken, ts.SyntaxKind.QuestionQuestionToken].includes(value.operatorToken.kind)) {
    return [...objectStatusValues(value.left, scanned, depth), ...objectStatusValues(value.right, scanned, depth)];
  }
  if (ts.isIdentifier(value) && value.text in STATUS_FREE_CONSTANTS) return [];
  if (ts.isIdentifier(value) && depth < MAX_DEPTH) {
    const use = bindingUse(value, scanned);
    if (!use) return UNKNOWN;
    return [...(use.opaque || use.objectOpaque ? UNKNOWN : []),
      ...use.assigned.flatMap((expression) => objectStatusValues(expression, scanned, depth + 1)),
      ...use.statusWrites.flatMap((expression) => statusValues(expression, scanned, depth + 1))];
  }
  return UNKNOWN;
}

/** `{A,B,?}`: the distinct values, in plain code-unit order. */
const valueSet = (values: readonly string[]) => `{${[...new Set(values)].sort(compareOrdinal).join(",")}}`;

/** Listed only when its content can reach a sale status or a value the census cannot read. */
const siteOf = (label: string, values: readonly string[]): string[] =>
  values.some((value) => value === "?" || SALE_STATUSES.has(value)) ? [`${label}${valueSet(values)}`] : [];

/** The sites one data object literal yields: its `status`, and those of every object a spread may add. */
function objectSites(object: ts.ObjectLiteralExpression, scanned: Scanned): string[] {
  const sites: string[] = [];
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property)) {
      if (ts.isComputedPropertyName(property.name)) {
        sites.push(`computed:${property.name.getText(scanned.source)}{?}`);
        continue;
      }
      if (property.name.getText(scanned.source).replace(/^["']|["']$/g, "") !== "status") continue;
      const status = literalStatus(property.initializer);
      if (status === null) sites.push(...siteOf(`computed:${property.initializer.getText(scanned.source)}`, statusValues(property.initializer, scanned, 0)));
      else if (SALE_STATUSES.has(status)) sites.push(status);
    } else if (ts.isShorthandPropertyAssignment(property) && property.name.text === "status") {
      sites.push(...siteOf("computed:status", statusValues(property.name, scanned, 0)));
    } else if (ts.isSpreadAssignment(property)) {
      sites.push(...spreadSites(property.expression, scanned));
    }
  }
  return sites;
}

function spreadSites(node: ts.Expression, scanned: Scanned): string[] {
  const value = unwrap(node);
  if (ts.isObjectLiteralExpression(value)) return objectSites(value, scanned);
  if (ts.isConditionalExpression(value)) return [...spreadSites(value.whenTrue, scanned), ...spreadSites(value.whenFalse, scanned)];
  if (ts.isBinaryExpression(value) && value.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return spreadSites(value.right, scanned);
  if (ts.isIdentifier(value) && value.text in STATUS_FREE_CONSTANTS) return [];
  return siteOf(`spread:${value.getText(scanned.source)}`, objectStatusValues(value, scanned, 0));
}

/** A write's data payload: an object literal, or a conditional choosing between payloads, read through; anything else by content. */
function payloadSites(node: ts.Expression, scanned: Scanned): string[] {
  const value = unwrap(node);
  if (ts.isObjectLiteralExpression(value)) return objectSites(value, scanned);
  if (ts.isConditionalExpression(value)) return [...payloadSites(value.whenTrue, scanned), ...payloadSites(value.whenFalse, scanned)];
  return siteOf(`payload:${value.getText(scanned.source)}`, objectStatusValues(value, scanned, 0));
}

const PAYLOAD_KEYS = new Set(["data", "create", "update"]);

/** The sites a write's WHOLE arguments yield: its data/create/update payloads; whatever it cannot read is opaque. */
function argsSites(node: ts.Expression, scanned: Scanned, depth: number): string[] {
  const value = unwrap(node);
  const opaque = [`payload:${value.getText(scanned.source)}{?}`];
  if (ts.isConditionalExpression(value)) return [...argsSites(value.whenTrue, scanned, depth), ...argsSites(value.whenFalse, scanned, depth)];
  if (ts.isObjectLiteralExpression(value)) {
    const sites: string[] = [];
    for (const property of value.properties) {
      if (ts.isSpreadAssignment(property)) {
        sites.push(`payload:...${property.expression.getText(scanned.source)}{?}`);
      } else if (ts.isShorthandPropertyAssignment(property) && PAYLOAD_KEYS.has(property.name.text)) {
        sites.push(...payloadSites(property.name, scanned));
      } else if (ts.isPropertyAssignment(property)) {
        if (ts.isComputedPropertyName(property.name)) {
          sites.push(`payload:${property.name.getText(scanned.source)}{?}`);
          continue;
        }
        if (!PAYLOAD_KEYS.has(property.name.getText(scanned.source).replace(/^["']|["']$/g, ""))) continue;
        const initializer = unwrap(property.initializer);
        const payloads = ts.isArrayLiteralExpression(initializer) ? initializer.elements : [property.initializer];
        for (const payload of payloads) sites.push(...payloadSites(payload, scanned));
      }
    }
    return sites;
  }
  if (ts.isIdentifier(value) && depth < MAX_DEPTH) {
    const use = bindingUse(value, scanned);
    if (!use) return opaque;
    // Its own `data` written through the name (`args.data = …`) is as unreadable as any other member write.
    const unreadable = use.opaque || use.objectOpaque || use.statusWrites.length > 0 || use.assigned.length === 0;
    return [...(unreadable ? opaque : []), ...use.assigned.flatMap((expression) => argsSites(expression, scanned, depth + 1))];
  }
  return opaque;
}

/** One classified site: its `value` string and the booking write call it came from. */
interface Site {
  value: string;
  write: ts.CallExpression;
}

/** Every classified site in one file's source (one per occurrence). */
function bookingSaleStatusSites(text: string, file: string): Site[] {
  const { source, checker } = bind(text, file);
  const sites: Site[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITE_METHODS.has(node.expression.name.text)) {
      const delegate = unwrap(node.expression.expression);
      const isBooking = (ts.isPropertyAccessExpression(delegate) && delegate.name.text === "booking")
        || (ts.isElementAccessExpression(delegate) && ts.isStringLiteralLike(delegate.argumentExpression) && delegate.argumentExpression.text === "booking");
      if (isBooking) {
        const [argument] = node.arguments;
        const values = argument ? argsSites(argument, { source, checker, site: node }, 0) : ["payload:none{?}"];
        sites.push(...values.map((value) => ({ value, write: node })));
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return sites;
}

/**
 * A raw `UPDATE "Booking"` that sets the status, which no classification can
 * admit: quoted or bare `status` (the column is lowercase, so both name it),
 * an alias with or without AS, `ONLY` and a `public` schema, and only inside
 * the SET list, so a WHERE that merely reads the status is not a write.
 */
const RAW_STATUS_UPDATE = new RegExp(
  String.raw`\bUPDATE\s+(?:ONLY\s+)?(?:"?public"?\.)?"Booking"(?:\s+(?:AS\s+)?(?!SET\b)"?\w+"?)?\s+SET\b`
  + String.raw`(?:(?!\bWHERE\b|\bFROM\b|\bRETURNING\b)[^;\x60])*?(?:^|[\s,(])(?:"?\w+"?\.)?(?:"status"|status)\s*=`,
  "i",
);

const scanned = productionSourceFiles(ROOT).filter((file) => !file.startsWith("prisma/"));

/** A write's place, as the failure names it: `file:line`. */
const placeOf = (file: string, write: ts.Node): string =>
  `${file}:${write.getSourceFile().getLineAndCharacterOfPosition(write.getStart()).line + 1}`;

/**
 * THE POSTS PAIRING, PER WRITE (#4928): each write whose classification names a
 * posting call must have that call in its OWN enclosing function, the nearest
 * function-like ancestor of the write, and a function holding several such
 * writes must make at least as many of those calls as it has writes. A call
 * anywhere else in the file, in a sibling function, or in a closure nested
 * under the write's function (which may never run) does not count. A write is
 * one booking write call: an upsert cancelling on both create and update, or a
 * payload choosing between two cancelling objects, is one write needing one
 * post, though it yields two sites. `postFor` gives the call a site's value
 * must make, or undefined for a site that need not post. `checked` counts sites,
 * as REVIEWED does; each write of a short function is returned once, as
 * `file:line value(s): …`.
 */
function unpairedWrites(
  file: string,
  sites: readonly Site[],
  postFor: (value: string) => string | undefined,
  countCalls: (scope: ts.Node, call: string) => number = callsInOwnBody,
): { checked: number; unpaired: string[] } {
  const byScope = new Map<ts.Node, Map<string, Site[]>>();
  for (const site of sites) {
    const call = postFor(site.value);
    if (call === undefined) continue;
    const scope = enclosingFunction(site.write);
    const calls = byScope.get(scope) ?? new Map<string, Site[]>();
    calls.set(call, [...(calls.get(call) ?? []), site]);
    byScope.set(scope, calls);
  }
  let checked = 0;
  const unpaired: string[] = [];
  for (const [scope, calls] of byScope) {
    for (const [call, sitesForCall] of calls) {
      checked += sitesForCall.length;
      // One entry per write call, with every value its sites set under this poster.
      const writes = new Map<ts.CallExpression, string[]>();
      for (const { value, write } of sitesForCall) writes.set(write, [...(writes.get(write) ?? []), value]);
      const made = countCalls(scope, call);
      if (made >= writes.size) continue;
      for (const [write, values] of writes) {
        unpaired.push(`${placeOf(file, write)} ${[...new Set(values)].join(",")}: its enclosing function makes ${made} ${call}(...) call(s) for ${writes.size} write(s)`);
      }
    }
  }
  return { checked, unpaired };
}

function census(): {
  found: Record<string, number>;
  checked: number;
  unpaired: string[];
  paymentRowChecked: number;
  withoutPaymentRow: string[];
} {
  const found: Record<string, number> = {};
  const perFile: [string, Site[]][] = [];
  for (const file of scanned) {
    const text = readFileSync(join(ROOT, file), "utf8");
    if (!/\bbooking\b/.test(text)) continue;
    const sites = bookingSaleStatusSites(text, file);
    for (const { value } of sites) found[`${file}|${value}`] = (found[`${file}|${value}`] ?? 0) + 1;
    perFile.push([file, sites]);
  }
  // Keyed by the file's full count, as REVIEWED is: an unlisted key is the first test's failure, not this one's.
  const paired = perFile.map(([file, sites]) => unpairedWrites(file, sites, (value) => {
    const classification = REVIEWED[`${file}|${value}|${found[`${file}|${value}`]}`];
    return classification?.kind === "POSTS" ? classification.call : undefined;
  }));
  // ALP-1039: the same per-write pairing, against the Payment-row call each PAID-reaching write names.
  const rowed = perFile.map(([file, sites]) =>
    unpairedWrites(file, sites, (value) => PAID_PAYMENT_ROW[`${file}|${value}|${found[`${file}|${value}`]}`], paymentRowCallsInOwnBody),
  );
  return {
    found,
    checked: paired.reduce((sum, { checked }) => sum + checked, 0),
    unpaired: paired.flatMap(({ unpaired }) => unpaired),
    paymentRowChecked: rowed.reduce((sum, { checked }) => sum + checked, 0),
    withoutPaymentRow: rowed.flatMap(({ unpaired }) => unpaired),
  };
}

/**
 * ALP-1039: COMPLETED IS REACHED ONLY FROM PAID, so a finished stay has the
 * Payment row its PAID write gave it. Every booking write whose payload can set
 * COMPLETED (a literal, or a computed, shorthand or spread status the census's
 * own value resolution reads as COMPLETED) must guard its `where` on a literal
 * PAID status. A status the scan cannot read (`?`) is the census above's
 * listed, reviewed site.
 */
function completedWrites(text: string, file: string): { place: string; guardedOnPaid: boolean }[] {
  const { source, checker } = bind(text, file);
  const found: { place: string; guardedOnPaid: boolean }[] = [];
  const literalWhereStatus = (object: ts.Expression | undefined): string | null => {
    const value = object ? unwrap(object) : undefined;
    if (!value || !ts.isObjectLiteralExpression(value)) return null;
    for (const property of value.properties) {
      if (ts.isPropertyAssignment(property) && !ts.isComputedPropertyName(property.name)
        && property.name.getText(source).replace(/^["']|["']$/g, "") === "status") return literalStatus(property.initializer);
    }
    return null;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && WRITE_METHODS.has(node.expression.name.text)) {
      const delegate = unwrap(node.expression.expression);
      const isBooking = (ts.isPropertyAccessExpression(delegate) && delegate.name.text === "booking")
        || (ts.isElementAccessExpression(delegate) && ts.isStringLiteralLike(delegate.argumentExpression) && delegate.argumentExpression.text === "booking");
      const [argument] = node.arguments;
      const args = isBooking && argument ? unwrap(argument) : undefined;
      if (args && ts.isObjectLiteralExpression(args)) {
        const property = (name: string) => {
          const match = args.properties.find((entry) => ts.isPropertyAssignment(entry) && entry.name.getText(source) === name);
          return match && ts.isPropertyAssignment(match) ? match.initializer : undefined;
        };
        const scanned = { source, checker, site: node };
        const reachesCompleted = [property("data"), property("create"), property("update")]
          .some((payload) => payload !== undefined && objectStatusValues(payload, scanned, 0).includes("COMPLETED"));
        if (reachesCompleted) found.push({ place: placeOf(file, node), guardedOnPaid: literalWhereStatus(property("where")) === "PAID" });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The status values a site's value names: `PAID`, or the `{…}` set of a computed, payload or spread site. */
const siteValueStatuses = (value: string): string[] => {
  const set = /\{([^}]*)\}$/.exec(value);
  return set ? (set[1] ?? "").split(",") : [value];
};

/**
 * REVIEWED entries that can make a booking PAID, whatever their kind: any whose
 * value names PAID (so a PAID writer classified NOT_A_SALE is still held to its
 * row), and any POSTS entry that is not a cancellation, a confirmation whose
 * computed status the scan cannot read (`{?}`). An unreadable (`?`) site
 * classified NO_SALE_STATUS is excluded on review alone: each was read and
 * never newly reaches PAID, so a new one needs the same reading.
 */
const paidReachingEntries = () =>
  Object.entries(REVIEWED)
    .filter(([site, classification]) => {
      const value = site.split("|")[1] ?? "";
      return siteValueStatuses(value).includes("PAID") || (classification.kind === "POSTS" && value !== "CANCELLED");
    })
    .map(([site]) => site);

describe("every booking PAID/CANCELLED writer is classified (#4628)", () => {
  const { found, checked, unpaired, paymentRowChecked, withoutPaymentRow } = census();

  it("finds exactly the reviewed writers, by file, value and count", () => {
    const actual = Object.entries(found).map(([site, count]) => `${site}|${count}`).sort();
    expect(actual, "a writer that sets a booking PAID or CANCELLED (or a status the scan cannot read) is unclassified").toEqual(Object.keys(REVIEWED).sort());
  });

  it("holds each POSTS write to its posting call, in the write's own function", () => {
    expect(unpaired, "a PAID/CANCELLED write must post its journal event in the same function").toEqual([]);
    // Every write a POSTS entry counts was held to its post: a drifted lookup cannot pass by checking nothing.
    const posting = Object.entries(REVIEWED).filter(([, classification]) => classification.kind === "POSTS");
    expect(checked, "writes paired with a post").toBe(posting.reduce((sum, [site]) => sum + Number(site.split("|").at(-1)), 0));
  });

  it("gives every write that can make a booking PAID its Payment row, in the write's own function (ALP-1039)", () => {
    expect(Object.keys(PAID_PAYMENT_ROW).sort(), "each PAID-reaching REVIEWED entry names its Payment-row call").toEqual(paidReachingEntries().sort());
    expect(withoutPaymentRow, "a PAID write must write (or hold) the booking's Payment row in the same function").toEqual([]);
    // Every PAID-reaching write was held to a row call: a drifted lookup cannot pass by checking nothing.
    expect(paymentRowChecked, "PAID writes paired with a Payment row").toBe(
      paidReachingEntries().reduce((sum, site) => sum + Number(site.split("|").at(-1)), 0),
    );
  });

  it("reaches COMPLETED only through a write guarded on PAID (ALP-1039)", () => {
    const writes = scanned.flatMap((file) => {
      const text = readFileSync(join(ROOT, file), "utf8");
      return /\bCOMPLETED\b/.test(text) && /\bbooking\b/.test(text) ? completedWrites(text, file) : [];
    });
    expect(writes.map(({ place }) => place.replace(/:\d+$/, "")), "the booking writers that set COMPLETED").toEqual(["src/lib/cron-complete-bookings.ts"]);
    expect(writes.filter(({ guardedOnPaid }) => !guardedOnPaid), "a COMPLETED write not guarded on a PAID status").toEqual([]);
    // Fixture proof: an unguarded write is named; a guarded one is not; a chore's COMPLETED is not a booking's.
    expect(completedWrites("await tx.booking.updateMany({ where: { id }, data: { status: BookingStatus.COMPLETED } });", "f.ts")).toEqual([{ place: "f.ts:1", guardedOnPaid: false }]);
    expect(completedWrites("await tx.booking.updateMany({ where: { id, status: BookingStatus.PAID }, data: { status: BookingStatus.COMPLETED } });", "f.ts")).toEqual([{ place: "f.ts:1", guardedOnPaid: true }]);
    expect(completedWrites('await tx.choreAssignment.update({ where: { id }, data: { status: "COMPLETED" } });', "f.ts")).toEqual([]);
    // A computed, shorthand or spread COMPLETED, and a bracketed delegate, are read too.
    expect(completedWrites("const next = BookingStatus.COMPLETED;\nawait tx.booking.update({ where: { id }, data: { status: next } });", "f.ts")).toEqual([{ place: "f.ts:2", guardedOnPaid: false }]);
    expect(completedWrites("const status = BookingStatus.COMPLETED;\nawait tx.booking.update({ where: { id }, data: { status } });", "f.ts")).toEqual([{ place: "f.ts:2", guardedOnPaid: false }]);
    expect(completedWrites("const done = { status: BookingStatus.COMPLETED };\nawait tx[\"booking\"].update({ where: { id }, data: { ...done } });", "f.ts")).toEqual([{ place: "f.ts:2", guardedOnPaid: false }]);
  }, CENSUS_TIMEOUT_MS);

  it.each(Object.entries(PAYMENT_ROW_HELPERS))("%s writes the Payment row itself (ALP-1039)", (name, { file, call }) => {
    const text = readFileSync(join(ROOT, file), "utf8");
    const { source } = bind(text, file);
    const declared: ts.Node[] = [];
    const visit = (node: ts.Node): void => {
      if (ts.isFunctionDeclaration(node) && node.name?.text === name) declared.push(node);
      ts.forEachChild(node, visit);
    };
    visit(source);
    expect(declared, `${file} declares ${name}`).toHaveLength(1);
    expect(paymentRowCallsInOwnBody(declared[0]!, call), `${name} calls ${call}`).toBeGreaterThan(0);
  });

  it("counts a Payment delegate call, and only that, as a row write (fixture proof)", () => {
    const unpaidRow = (code: string, call: string) =>
      unpairedWrites("fixture.ts", bookingSaleStatusSites(code, "fixture.ts"), (value) => (value === "PAID" ? call : undefined), paymentRowCallsInOwnBody).unpaired;
    const PAID = "await tx.booking.updateMany({ where, data: { status: BookingStatus.PAID } });";
    expect(unpaidRow(`async function f(tx) {\n  ${PAID}\n  await tx.payment.create({ data });\n}`, "payment.create")).toEqual([]);
    expect(unpaidRow(`async function f(tx) {\n  ${PAID}\n  await tx.paymentLink.create({ data });\n}`, "payment.create"), "another model")
      .toEqual(["fixture.ts:2 PAID: its enclosing function makes 0 payment.create(...) call(s) for 1 write(s)"]);
    expect(unpaidRow(`async function f(tx) {\n  ${PAID}\n  await tx.payment.findUnique({ where });\n}`, "payment.create"), "a read is no row write").toHaveLength(1);
    expect(unpaidRow(`async function f(tx) {\n  ${PAID}\n  const later = () => tx.payment.create({ data });\n}`, "payment.create"), "a nested closure").toHaveLength(1);
    expect(unpaidRow(`async function f(tx) {\n  ${PAID}\n  await writeRow(tx);\n}`, "writeRow"), "a named helper").toEqual([]);
  });

  it("refuses a raw SQL status write to a booking", () => {
    const offenders = scanned.filter((file) => RAW_STATUS_UPDATE.test(stripComments(readFileSync(join(ROOT, file), "utf8"))));
    expect(offenders).toEqual([]);
    for (const write of [
      'await tx.$executeRaw`UPDATE "Booking" SET "status" = \'CANCELLED\' WHERE id = ${id}`',
      'UPDATE "Booking" SET status = \'PAID\' WHERE id = 1',
      'UPDATE "Booking" b SET "status" = \'CANCELLED\' WHERE b.id = 1',
      'UPDATE "Booking" AS b SET status = \'PAID\'',
      'UPDATE ONLY public."Booking" SET "deletedAt" = now(), status = \'CANCELLED\'',
      'UPDATE "public"."Booking" SET\n  "status" = $1::"BookingStatus" WHERE id = $2',
    ]) {
      expect(write).toMatch(RAW_STATUS_UPDATE);
    }
    for (const other of [
      'await tx.$executeRaw`UPDATE "Booking" SET "deletedAt" = now() WHERE id = ${id}`',
      'UPDATE "Booking" SET "notes" = NULL WHERE "status" = \'PAID\'',
      'UPDATE "Booking" b SET "statusNote" = \'x\' WHERE b.id = 1',
      'UPDATE "Payment" SET status = \'SUCCEEDED\'',
    ]) {
      expect(other).not.toMatch(RAW_STATUS_UPDATE);
    }
  }, CENSUS_TIMEOUT_MS);

  it("checks the status-free constants it lets a spread name", () => {
    for (const [name, value] of Object.entries(STATUS_FREE_CONSTANTS)) expect(Object.keys(value), name).not.toContain("status");
  });

  it("pairs each write with its post in the write's own function (fixture proof)", () => {
    const unpaired = (code: string) =>
      unpairedWrites("fixture.ts", bookingSaleStatusSites(code, "fixture.ts"), (value) => (value === "CANCELLED" ? "postCancel" : undefined)).unpaired;
    const CANCEL = "await tx.booking.update({ where, data: { status: BookingStatus.CANCELLED } });";
    expect(unpaired(`async function f(tx) {\n  ${CANCEL}\n  if (bound) await postCancel(tx);\n}`), "a write and its post in one function").toEqual([]);
    expect(unpaired(`async function f(tx) {\n  ${CANCEL}\n}\nasync function g(tx) {\n  await postCancel(tx);\n}`), "a post in a sibling function")
      .toEqual(["fixture.ts:2 CANCELLED: its enclosing function makes 0 postCancel(...) call(s) for 1 write(s)"]);
    // Decided (#4928): a closure under the write's function may never run, so its post is not the write's.
    expect(unpaired(`async function f(tx) {\n  ${CANCEL}\n  const later = async () => { await postCancel(tx); };\n}`), "a post in a nested closure")
      .toEqual(["fixture.ts:2 CANCELLED: its enclosing function makes 0 postCancel(...) call(s) for 1 write(s)"]);
    // The write's own function is the nearest one: a write in a callback pairs with a post in that callback.
    expect(unpaired(`async function f() {\n  await prisma.$transaction(async (tx) => {\n    ${CANCEL}\n  });\n  await postCancel();\n}`), "a post outside the write's callback")
      .toEqual(["fixture.ts:3 CANCELLED: its enclosing function makes 0 postCancel(...) call(s) for 1 write(s)"]);
    expect(unpaired(`async function f() {\n  await prisma.$transaction(async (tx) => {\n    ${CANCEL}\n    await postCancel(tx);\n  });\n}`)).toEqual([]);
    // Only a direct call by name: a same-named method, or a helper that may post, is not the named call.
    expect(unpaired(`async function f(tx) {\n  ${CANCEL}\n  await ledger.postCancel(tx);\n}`)).toHaveLength(1);
    expect(unpaired(`async function f(tx) {\n  ${CANCEL}\n  await cancelAndPost(tx);\n}`)).toHaveLength(1);
    // Each write is held to its own post: a second write in a function that does not post fails on its own line.
    expect(unpaired(`async function f(tx) {\n  ${CANCEL}\n  await postCancel(tx);\n}\nasync function g(tx) {\n  ${CANCEL}\n}`))
      .toEqual(["fixture.ts:6 CANCELLED: its enclosing function makes 0 postCancel(...) call(s) for 1 write(s)"]);
    // Several writes in one function need as many posts: one post does not cover two cancel paths.
    expect(unpaired(`async function f(tx) {\n  if (a) {\n    ${CANCEL}\n    await postCancel(tx);\n  } else {\n    ${CANCEL}\n  }\n}`)).toEqual([
      "fixture.ts:3 CANCELLED: its enclosing function makes 1 postCancel(...) call(s) for 2 write(s)",
      "fixture.ts:6 CANCELLED: its enclosing function makes 1 postCancel(...) call(s) for 2 write(s)",
    ]);
    expect(unpaired(`async function f(tx) {\n  if (a) {\n    ${CANCEL}\n    await postCancel(tx);\n  } else {\n    ${CANCEL}\n    await postCancel(tx);\n  }\n}`)).toEqual([]);
    // One write call is one write, however many sites it yields: an upsert cancelling on create and update needs one post.
    const UPSERT = "await tx.booking.upsert({ where, create: { status: BookingStatus.CANCELLED }, update: { status: BookingStatus.CANCELLED } });";
    expect(unpaired(`async function f(tx) {\n  ${UPSERT}\n  await postCancel(tx);\n}`), "an upsert cancelling on both arms").toEqual([]);
    expect(unpaired(`async function f(tx) {\n  ${UPSERT}\n}`), "an unposted upsert is named once")
      .toEqual(["fixture.ts:2 CANCELLED: its enclosing function makes 0 postCancel(...) call(s) for 1 write(s)"]);
    // A site that need not post is not held to one.
    expect(unpaired("async function f(tx) { await tx.booking.update({ where, data: { status: BookingStatus.PAID } }); }")).toEqual([]);
  });

  it("sees every form a status write can take (fixture proof)", () => {
    const sites = (code: string) => bookingSaleStatusSites(code, "fixture.ts").map(({ value }) => value);
    expect(sites("await tx.booking.update({ where, data: { status: BookingStatus.PAID } });")).toEqual(["PAID"]);
    expect(sites('await prisma.booking.updateMany({ where, data: { status: "CANCELLED", x: 1 } });')).toEqual(["CANCELLED"]);
    expect(sites("await db.booking.create({ data: { status: BookingStatus.CONFIRMED } });")).toEqual([]);
    expect(sites("await tx.booking.update({ where, data: { status: next } });")).toEqual(["computed:next{?}"]);
    // By content: a name's reachable values are read where it is declared, so a new PAID in one changes the key.
    expect(sites("function f(x) { let next = BookingStatus.PENDING; if (x) next = BookingStatus.PAID; return tx.booking.update({ where, data: { status: next } }); }"))
      .toEqual(["computed:next{PAID,PENDING}"]);
    expect(sites("function f() { const next = x ? BookingStatus.PENDING : BookingStatus.CONFIRMED; return tx.booking.update({ where, data: { status: next } }); }")).toEqual([]);
    expect(sites("function f() { const data = { status: BookingStatus.PENDING }; return tx.booking.update({ where, data: data }); }")).toEqual([]);
    // #4659 delta lens, d-4: shorthand `{ where, data }` is read through, and a top-level spread is opaque.
    expect(sites("function f() { const data = { status: BookingStatus.PENDING }; return tx.booking.update({ where, data }); }")).toEqual([]);
    expect(sites("function f() { const data = { status: BookingStatus.PAID }; return tx.booking.update({ where, data }); }")).toEqual(["payload:data{PAID}"]);
    expect(sites("async function f(base) { await tx.booking.update({ ...base }); }")).toEqual(["payload:...base{?}"]);
    // d-1: whole arguments passed by name are walked for their data, never read as the data.
    expect(sites("async function f(id) { const args = { where: { id }, data: { status: BookingStatus.PAID } }; await tx.booking.update(args); }")).toEqual(["PAID"]);
    expect(sites("async function f(id) { const args = { where: { id }, data: { status: BookingStatus.PAID } }; await tx.booking.updateMany(args); }")).toEqual(["PAID"]);
    expect(sites("async function f(id) { const args = { where: { id }, data: { status: BookingStatus.PAID } } satisfies Prisma.BookingUpdateArgs; await tx.booking.update(args); }")).toEqual(["PAID"]);
    expect(sites("async function f(args) { await tx.booking.update(args); }")).toEqual(["payload:args{?}"]);
    // d-2: a payload name the scanner cannot follow fails closed.
    expect(sites("async function f(cancel) { const data: Prisma.BookingUpdateInput = {}; if (cancel) Object.assign(data, { status: BookingStatus.CANCELLED }); await tx.booking.update({ where, data: data }); }"))
      .toEqual(["payload:data{?}"]);
    expect(sites("async function f() { const updateData = { notes: null }; applyCancellation(updateData); await tx.booking.update({ where, data: updateData }); }"))
      .toEqual(["payload:updateData{?}"]);
    expect(sites("async function f(k, v) { const updateData = { notes: null }; updateData[k] = v; await tx.booking.update({ where, data: updateData }); }"))
      .toEqual(["payload:updateData{?}"]);
    expect(sites("async function f(input) { const data = input.cancelData ?? { notes: null }; await tx.booking.update({ where, data: data }); }"))
      .toEqual(["payload:data{?}"]);
    // d-3: a status bound where the scanner cannot see its value, or shadowed elsewhere, stays unknown.
    expect(sites("async function f(tx, status: BookingStatus) { if (!status) status = BookingStatus.PENDING; await tx.booking.update({ where, data: { status } }); }"))
      .toEqual(["computed:status{?,PENDING}"]);
    expect(sites("async function f(input, x) { let { next } = input; if (x) next = BookingStatus.PENDING; await tx.booking.update({ where, data: { status: next } }); }"))
      .toEqual(["computed:next{?,PENDING}"]);
    expect(sites("function f(tx, next) { const g = () => { const next = BookingStatus.PENDING; return next; }; g(); return tx.booking.update({ where, data: { status: next } }); }"))
      .toEqual(["computed:next{?}"]);
    expect(sites('import { next } from "./x"; function g() { const next = BookingStatus.PENDING; return next; } function f() { return tx.booking.update({ where, data: { status: next } }); }'))
      .toEqual(["computed:next{?}"]);
    expect(sites("async function f(rows) { for (const next of rows) await tx.booking.update({ where, data: { status: next } }); }")).toEqual(["computed:next{?}"]);
    expect(sites("async function f() { try { x(); } catch (next) { await tx.booking.update({ where, data: { status: next } }); } }")).toEqual(["computed:next{?}"]);
    expect(sites("function f() { const data: Record<string, unknown> = { status: BookingStatus.PENDING }; data.status = BookingStatus.PAID; return tx.booking.updateMany({ where, data: data }); }"))
      .toEqual(["payload:data{PAID,PENDING}"]);
    expect(sites('function f() { const extra = { x: 1 }; extra["status"] = "CANCELLED"; return tx.booking.update({ where, data: { ...extra } }); }'))
      .toEqual(["spread:extra{CANCELLED}"]);
    expect(sites("await tx.booking.update({ where, data: { ...(legacy ? { status: BookingStatus.CANCELLED } : {}) } });")).toEqual(["CANCELLED"]);
    expect(sites("await tx.booking.update({ where, data: { ...(ok && { status: BookingStatus.PAID }) } });")).toEqual(["PAID"]);
    expect(sites("await tx.booking.update({ where, data: { ...extra } });")).toEqual(["spread:extra{?}"]);
    expect(sites("await tx.booking.update({ where, data: { ...RELEASE_WHOLE_LODGE_HOLD_UPDATE } });")).toEqual([]);
    expect(sites("await tx.booking.updateMany({ where, data: payload });")).toEqual(["payload:payload{?}"]);
    expect(sites("await tx.booking.update({ where, data: on ? { flag: true } : { status: BookingStatus.CANCELLED } });")).toEqual(["CANCELLED"]);
    expect(sites("await tx.booking.upsert({ where, create: { status: BookingStatus.PAID }, update: { status } });")).toEqual(["PAID", "computed:status{?}"]);
    expect(sites('await tx["booking"].update({ where, data: { status: BookingStatus.PAID } });')).toEqual(["PAID"]);
    expect(sites("await tx.booking.findMany({ where: { status: BookingStatus.PAID } });")).toEqual([]);
    expect(sites("await tx.booking.updateMany({ where: { status: BookingStatus.PAID }, data: { notes: null } });")).toEqual([]);
  });
});
