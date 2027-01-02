/**
 * #4517 section 5: EVERY `memberCredit` WRITE UNDER `src/` IS CLASSIFIED, as posting (its row reaches the
 * member-money journal through a named door) or metadata-only (it changes no money, and names the columns it does
 * change). A site this file does not list, a listed one that has gone, one more write in a listed function, a door
 * call removed, a column added, and a caller that gives a writer no journal to post to all fail.
 *
 * What it leaves to `booking-ledger-credit-writers.test.ts` (#3599, `INV-MONEY-035`): the bans on rewriting a row's
 * money or booking link, on raw SQL and on nested relation writes, and the booking-ledger sync beside each create.
 * STATED LIMIT: it proves the door is called where the write is made and the journal is named in each call to a
 * writer, not that every branch posts or that the journal named is live, and it follows a function that hands a
 * journal on only when that is a `function` declaring `journal?` in its own parameters; that each writer posts its row once, at the
 * row's cents, is proven by `member-money-credit-writers.realdb.test.ts`.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";
import { delegateUsesBeyondReads, productionSourceFiles } from "./support/prisma-delegate-read-scan";
import { isDelegateCall } from "./support/function-scope";

const ROOT = resolve(__dirname, "../../..");
const CREATES = ["create", "createMany", "createManyAndReturn"];
const WRITES = [...CREATES, "update", "updateMany", "updateManyAndReturn", "upsert", "delete", "deleteMany"];

type FunctionId = `${string}#${string}`;

interface PostingSite {
  at: FunctionId;
  /** How many creates the function makes, by method. */
  creates: Record<string, number>;
  /** Each door that posts the rows, and how many times the function at the end of `via` (or this one) calls it. */
  doors: Record<string, number>;
  /**
   * Where the doors are called when not in the writing function itself: each function calls, or is called by, the one
   * before it, starting from the writer. When it is the writer's caller that posts, every caller is a route.
   */
  via?: FunctionId[][];
  why: string;
}

const CREDIT = "src/lib/member-credit.ts";
const RESERVE = "src/lib/admin-credit-deduction-reserve.ts";
const REPAIRS = "src/lib/xero-inbound/credit-note-repairs.ts";
const APPROVAL: FunctionId[] = [`${CREDIT}#reviewAdminAdjustmentRequest`, `${CREDIT}#postApprovedAdjustment`];
const APPROVAL_DOORS = { postMemberCreditGrant: 1, postMemberCreditDeduction: 1 };

const POSTING: PostingSite[] = [
  { at: `${CREDIT}#createCancellationCredit`, creates: { create: 1 }, doors: { postMemberCreditGrant: 1 }, why: "R09: a cancellation refund held as credit" },
  { at: `${CREDIT}#createBookingModificationCredit`, creates: { create: 1 }, doors: { postMemberCreditGrant: 1 },
    via: [[`${CREDIT}#postReductionGrant`]], why: "R09: a price cut held as credit" },
  { at: `${CREDIT}#giveBackAppliedCredit`, creates: { create: 1 }, doors: { postMemberCreditGiveBack: 1 }, why: "R10: applied credit given back" },
  { at: `${CREDIT}#applyCreditToBooking`, creates: { create: 1 }, doors: { postMemberCreditApplication: 1 }, why: "R10: credit applied to a booking" },
  { at: `${CREDIT}#restoreCreditFromBooking`, creates: { createMany: 1 }, doors: { postMemberCreditRestore: 1 }, why: "R10: a cancellation restores applied credit" },
  { at: `${CREDIT}#postOpeningCreditRows`, creates: { createMany: 1 }, doors: { postMemberCreditGrant: 1 }, why: "R11: opening credit" },
  { at: `${CREDIT}#reverseOpeningCreditRows`, creates: { createMany: 1 }, doors: { postMemberCreditGrantReversal: 1 }, why: "R11: an opening batch reversed" },
  { at: `${CREDIT}#reviewAdminAdjustmentRequest`, creates: { create: 1 }, doors: APPROVAL_DOORS, via: [[APPROVAL[1]!]], why: "R11: an officer's approved grant" },
  { at: `${RESERVE}#writeNotelessCreditDeduction`, creates: { create: 1 }, doors: {},
    via: [[`${RESERVE}#reserveNotedCreditDeduction`], ["src/lib/own-money-receipt-recovery.ts#recoverOwnMoneyReceipt"]],
    why: "R11: the noteless part of a deduction, and an own-money withdrawal; each caller posts its own row (below)" },
  { at: `${RESERVE}#reserveNotedCreditDeduction`, creates: { create: 1 }, doors: APPROVAL_DOORS, via: [APPROVAL], why: "R11: an approved deduction's noted and converted-document rows" },
  { at: "src/lib/admin-credit-deduction-cancel.ts#cancelAdminCreditDeductionCorrection", creates: { create: 1 }, doors: { postMemberCreditWriteDownReversal: 1 },
    why: "R11: a cancelled deduction restored, whole or its unfinished lines (#5551)" },
  { at: "src/lib/member-credit-age-up.ts#postAgeUpCreditLot", creates: { create: 1 }, doors: { postMemberCreditGrant: 1 }, why: "R11: an age-up credit" },
  { at: "src/lib/xero-applied-credit-spent-outside-app.ts#convergeCreditNoteSpentOutsideApp", creates: { create: 2 },
    doors: { postMemberCreditGiveBack: 1, postMemberCreditOutsideSpend: 1 }, why: "R10 and R22: a booking's credit released, then written down as spent in Xero" },
  { at: "src/lib/xero-credit-note-mirror.ts#mirrorCreditNoteOutsideSpend", creates: { create: 2 },
    doors: { postMemberCreditOutsideSpend: 1, postMemberCreditOutsideSpendUndo: 1 }, why: "R22: a free lot spent in Xero, and that spend undone" },
  { at: `${REPAIRS}#repairAccountCreditAllocationBusinessState`, creates: { create: 2 }, doors: { postMemberCreditApplication: 1, postMemberCreditGiveBack: 1 },
    via: [[`${REPAIRS}#postRepairedAppliedCredit`]], why: "R10 from Xero: an allocation the app had not recorded, and its reconciliation" },
  { at: "src/lib/xero-inbound/invoice-paid-effects.ts#syncInternetBankingPaymentsForPaidInvoice", creates: { create: 2 }, doors: { postMemberCreditGrant: 2 },
    why: "R09: late cash on a cancelled booking, and a late capacity cancellation" },
];

/** The withdrawal route of `writeNotelessCreditDeduction` posts through a different door from the deduction's. */
const WITHDRAWAL = { at: "src/lib/own-money-receipt-recovery.ts#recoverOwnMoneyReceipt" as FunctionId, door: "postMemberCreditGrantReversal", calls: 1 };

interface MetadataSite {
  at: FunctionId;
  method: string;
  /** Each such call's `data` columns, sorted; `payload` names a variable payload `VARIABLE_PAYLOADS` in the #3599 census bounds. */
  columns: string[];
  why: string;
}

const NOTE = ["xeroCreditNoteId"];
const METADATA: MetadataSite[] = [
  { at: `${CREDIT}#assertMatchingBookingModificationCredit`, method: "update", columns: NOTE, why: "a replay fills in the note its credit was raised with" },
  { at: "src/lib/own-money-receipt-recovery.ts#recoverOwnMoneyReceipt", method: "updateMany", columns: ["approvalRequestId", "outsideSpendConvergedAt"],
    why: "retires the withdrawn lot; the withdrawal's own negative row carries the cents" },
  { at: "src/lib/xero-account-credit-note-stamp.ts#stampCancellationCreditXeroNote", method: "updateMany", columns: NOTE, why: "stamps the named credit with its note" },
  { at: "src/lib/xero-account-credit-note-stamp.ts#stampCancellationCreditXeroNote", method: "updateMany", columns: NOTE, why: "stamps the oldest matching credit where none is named" },
  { at: "src/lib/xero-account-credit-note-stamp.ts#stampBookingModificationCreditXeroNote", method: "updateMany", columns: NOTE, why: "stamps a price cut's credit with its note" },
  { at: "src/lib/xero-admin-grant-credit-note.ts#stampAdminGrantCreditNote", method: "updateMany", columns: NOTE, why: "stamps an approved grant with its note" },
  { at: "src/lib/xero-applied-credit-spent-outside-app.ts#convergeCreditNoteSpentOutsideApp", method: "updateMany", columns: NOTE, why: "marks the booking's applied rows as settled with the note" },
  { at: "src/lib/xero-applied-credit-stamp.ts#stampAppliedCreditAllocated", method: "updateMany", columns: ["xeroCashCreditId", "xeroCreditNoteId"],
    why: "marks applied rows with the document that paid them" },
  { at: `${REPAIRS}#repairAccountCreditAllocationBusinessState`, method: "update", columns: ["payload updates"], why: "corrects one linked row's description" },
  { at: `${REPAIRS}#repairAccountCreditAllocationBusinessState`, method: "updateMany", columns: ["description"], why: "corrects several linked rows' descriptions" },
  { at: `${REPAIRS}#repairAccountCreditAllocationBusinessState`, method: "update", columns: ["description", "xeroCreditNoteId"], why: "links the one unlinked row that matches the allocation" },
  { at: "src/lib/xero-own-money-overpayment.ts#stampReceipt", method: "updateMany", columns: ["xeroCashCreditId"], why: "backs an own-money lot with its Xero receipt" },
  { at: "src/lib/xero-resolve-member-credit-note.ts#withdrawMemberCreditNote", method: "updateMany", columns: NOTE, why: "takes back a note an officer named by mistake" },
];

/** Mentions the shared scan reports that write nothing: a relation filter on another table, or a read of a loaded relation. */
const MENTIONS: Record<string, { count: number; why: string }> = {
  [RESERVE]: { count: 1, why: "filters cash allocations by their credit's member" },
  "src/lib/booking-credit-notes.ts": { count: 1, why: "filters note allocations by their credit's member" },
  "src/lib/xero-cash-credit-slices.ts": { count: 1, why: "filters cash allocations by their credit's member" },
  [REPAIRS]: { count: 1, why: "reads a loaded slice's credit" },
  "src/lib/xero-sync-now.ts": { count: 1, why: "filters note allocations by their credit's member" },
};

interface FoundWrite { at: FunctionId; method: string; columns: string[] }
interface FileScan {
  writes: FoundWrite[];
  mentions: number;
  uses: Map<FunctionId, Map<string, number>>;
  /** Functions whose parameters make the journal optional, so a caller that leaves it out compiles and posts nothing. */
  journalOptional: FunctionId[];
  /** Calls by plain name that name no journal in their arguments. */
  callsWithoutJournal: { at: FunctionId; name: string }[];
  /** Names reached so that a call by name would not be seen: renamed, passed as a value, or a property of a module object. */
  indirect: { at: FunctionId; name: string }[];
}

/** The top-level declaration a node sits in, so a write inside a transaction callback belongs to its named function. */
function topLevelName(node: ts.Node): string {
  let at = node;
  while (at.parent && !ts.isSourceFile(at.parent)) at = at.parent;
  if (ts.isVariableStatement(at)) return at.declarationList.declarations.map((declaration) => declaration.name.getText()).join(",");
  return ts.isFunctionDeclaration(at) || ts.isClassDeclaration(at) ? at.name?.text ?? "(default)" : "(module)";
}

function dataColumns(call: ts.CallExpression): string[] {
  const argument = call.arguments[0];
  const data = argument && ts.isObjectLiteralExpression(argument)
    ? argument.properties.find((property) => property.name?.getText() === "data") : undefined;
  if (!data || !ts.isPropertyAssignment(data)) return ["(unreadable)"];
  if (!ts.isObjectLiteralExpression(data.initializer)) return [`payload ${data.initializer.getText()}`];
  return data.initializer.properties.map((property) => property.name?.getText() ?? "(spread)").sort();
}

/**
 * An identifier used as a value: called, or picked first and called after (`const door = spent ? postA : postB`).
 * Not a declaration's own name, a property's name or an import.
 */
function isValueUse(node: ts.Identifier): boolean {
  const { parent } = node;
  return !(("name" in parent && parent.name === node) || ts.isExportSpecifier(parent) || ts.isTypeNode(parent));
}

/** `module.name`, `module["name"]`, `{ name: other }`, `export { name as other }` or the bare value: a use a search for calls by name misses. */
function reachesIndirectly(node: ts.Identifier | ts.StringLiteralLike): boolean {
  const { parent } = node;
  if (ts.isElementAccessExpression(parent) && parent.argumentExpression === node) return ts.isStringLiteralLike(node);
  if (!ts.isIdentifier(node)) return false;
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) return true;
  if (ts.isBindingElement(parent)) return parent.propertyName === node;
  // Re-exported under its own name (`booking-modify.ts`), it is still called by that name.
  if (ts.isExportSpecifier(parent)) return parent.propertyName === node;
  return isValueUse(node) && !(ts.isCallExpression(parent) && parent.expression === node);
}

/** One parse per text: the cases below re-check the whole tree with one file changed. */
const scanned = new Map<string, FileScan>();
function scanFile(file: string, source: string): FileScan {
  const key = `${file}\0${source}`;
  const scan = scanned.get(key) ?? parseFile(file, source);
  scanned.set(key, scan);
  return scan;
}

function parseFile(file: string, source: string): FileScan {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const writes: FoundWrite[] = [];
  const uses: FileScan["uses"] = new Map();
  const journalOptional: FunctionId[] = [];
  const callsWithoutJournal: FileScan["callsWithoutJournal"] = [];
  const indirect: FileScan["indirect"] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const named = node.importClause?.namedBindings;
      if (named && ts.isNamedImports(named)) {
        for (const { propertyName } of named.elements) if (propertyName) indirect.push({ at: `${file}#(import)`, name: propertyName.text });
      }
      return;
    }
    const at: FunctionId = `${file}#${topLevelName(node)}`;
    if (ts.isFunctionDeclaration(node) && node.name && node.parameters.some((parameter) => /\bjournal\?\s*:/.test(parameter.getText()))) {
      journalOptional.push(`${file}#${node.name.text}`);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && !node.arguments.some((argument) => /\bjournal\b/.test(argument.getText()))) {
      callsWithoutJournal.push({ at, name: node.expression.text });
    }
    if ((ts.isIdentifier(node) || ts.isStringLiteralLike(node)) && reachesIndirectly(node)) indirect.push({ at, name: node.text });
    if (ts.isIdentifier(node) && isValueUse(node)) {
      const made = uses.get(at) ?? new Map<string, number>();
      uses.set(at, made.set(node.text, (made.get(node.text) ?? 0) + 1));
    } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && isDelegateCall(node, "memberCredit", WRITES)) {
      const method = node.expression.name.text;
      writes.push({ at, method, columns: CREATES.includes(method) ? [] : dataColumns(node) });
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  // An alias, a bracket access or a method this file does not know is a use beyond a read that is no write found above.
  return { writes, mentions: delegateUsesBeyondReads(source, file, (name) => name === "memberCredit").length - writes.length,
    uses, journalOptional, callsWithoutJournal, indirect };
}

const nameOf = (id: FunctionId) => id.slice(id.indexOf("#") + 1);

/** Every posting writer, and every function on the way from one to its door. */
const FOLLOWED = new Set(POSTING.flatMap(({ at, via }) => [at, ...(via ?? []).flat()]).map(nameOf));

/** Followed functions whose journal is optional, and every function with an optional journal that calls one, however far up. */
function journalWriters(scans: readonly FileScan[]): Set<string> {
  const optional = scans.flatMap(({ journalOptional, uses }) => journalOptional.map((id) => ({ name: nameOf(id), made: uses.get(id) })));
  const need = new Set(optional.map(({ name }) => name).filter((name) => FOLLOWED.has(name)));
  for (let size = -1; size !== need.size;) {
    size = need.size;
    for (const { name, made } of optional) if ([...need].some((writer) => made?.has(writer))) need.add(name);
  }
  return need;
}

/** Everything wrong with these files against the lists above, in words. */
function problems(sources: ReadonlyMap<string, string>): string[] {
  const found: string[] = [];
  const writes: FoundWrite[] = [];
  const uses: FileScan["uses"] = new Map();
  const scans: FileScan[] = [];
  for (const [file, source] of sources) {
    const scan = scanFile(file, source);
    scans.push(scan);
    writes.push(...scan.writes);
    for (const [at, made] of scan.uses) uses.set(at, made);
    const allowed = MENTIONS[file]?.count ?? 0;
    if (scan.mentions !== allowed) found.push(`${file}: ${scan.mentions} mention(s) of memberCredit that are neither a read nor a write this census can follow, ${allowed} listed`);
  }
  const count = (at: FunctionId, name: string) => uses.get(at)?.get(name) ?? 0;

  const tally = (keys: string[]) => {
    const counts = new Map<string, number>();
    for (const key of keys) counts.set(key, (counts.get(key) ?? 0) + 1);
    return counts;
  };
  const keyOf = ({ at, method, columns }: FoundWrite) => `${at} ${method}${columns.length > 0 ? ` of ${columns.join(", ")}` : ""}`;
  const seen = tally(writes.map(keyOf));
  const listed = tally([
    ...POSTING.flatMap(({ at, creates }) => Object.entries(creates).flatMap(([method, n]) => Array<string>(n).fill(keyOf({ at, method, columns: [] })))),
    ...METADATA.map(keyOf),
  ]);
  for (const key of new Set([...seen.keys(), ...listed.keys()])) {
    if (seen.get(key) !== listed.get(key)) found.push(`${key}: ${seen.get(key) ?? 0} found, ${listed.get(key) ?? 0} classified as posting or metadata-only`);
  }

  // Each function followed is only ever called by its own name...
  const needJournal = journalWriters(scans);
  for (const { at, name } of scans.flatMap((scan) => scan.indirect)) {
    if (FOLLOWED.has(name) || needJournal.has(name)) found.push(`${at} reaches ${name} other than by its own name, so its callers cannot be followed`);
  }
  // ...and a writer that posts only when given a journal, or a function that hands one on to it, is always given one.
  for (const { at, name } of scans.flatMap((scan) => scan.callsWithoutJournal)) {
    if (needJournal.has(name)) found.push(`${at} calls ${name} with no journal, so the credit row it writes is never posted`);
  }

  for (const site of POSTING) {
    const creates = Object.values(site.creates).reduce((sum, n) => sum + n, 0);
    for (const route of site.via ?? [[]]) {
      let before = site.at;
      for (const next of route) {
        const onward = count(before, nameOf(next));
        const inward = count(next, nameOf(before));
        if (onward + inward === 0) found.push(`${before} and ${next} no longer call one another, so nothing links the write to its door`);
        // The writer hands its rows on: one hand-over for each create.
        else if (onward > 0 && before === site.at && onward < creates) found.push(`${before} makes ${creates} credit rows and hands on ${onward} to ${nameOf(next)}`);
        // The caller posts: then every caller must be one this census follows.
        else if (onward === 0) {
          const followed = new Set((site.via ?? []).map((other) => other[route.indexOf(next)]));
          if (inward !== 1) found.push(`${next} calls ${nameOf(before)} ${inward} times and posts for one`);
          for (const [caller, made] of uses) {
            if (made.has(nameOf(before)) && !followed.has(caller)) found.push(`${caller} calls ${nameOf(before)}, which writes a credit row, and is not listed as posting it`);
          }
        }
        before = next;
      }
      for (const [door, n] of Object.entries(site.doors)) {
        if (count(before, door) !== n) found.push(`${before} calls ${door} ${count(before, door)} time(s), ${n} expected, for ${site.at}`);
      }
    }
  }
  if (count(WITHDRAWAL.at, WITHDRAWAL.door) !== WITHDRAWAL.calls) found.push(`${WITHDRAWAL.at} no longer posts its withdrawal through ${WITHDRAWAL.door}`);
  return [...new Set(found)];
}

/** Every production file under `src/` that names the delegate, a followed function, or one that hands a journal on to it. */
function creditSources(): Map<string, string> {
  const all = productionSourceFiles(ROOT).filter((file) => file.startsWith("src/")).map((file) => [file, readFileSync(join(ROOT, file), "utf8")] as const);
  const scans = new Map<string, FileScan>();
  let names = new Set(["memberCredit", ...FOLLOWED]);
  for (let size = -1; size !== names.size;) {
    size = names.size;
    const relevant = new RegExp(`\\b(?:${[...names].join("|")})\\b`);
    for (const [file, source] of all) if (!scans.has(file) && relevant.test(source)) scans.set(file, scanFile(file, source));
    names = new Set([...names, ...journalWriters([...scans.values()])]);
  }
  return new Map(all.filter(([file]) => scans.has(file)));
}

describe("every memberCredit write under src/ is posting or metadata-only (#4517)", { timeout: CENSUS_TIMEOUT_MS }, () => {
  const sources = creditSources();
  const edited = (file: string, from: string, to: string) => {
    const source = sources.get(file)!;
    expect(source.split(from).length, `the text this case edits is in ${file}`).toBeGreaterThan(1);
    return problems(new Map([...sources, [file, source.replace(from, to)]]));
  };

  it("lists each of them, and each posting one reaches its door", () => {
    expect(problems(sources)).toEqual([]);
    // So it cannot pass by seeing nothing: twenty creates and thirteen updates when this was written.
    const seen = [...sources].flatMap(([file, source]) => scanFile(file, source).writes);
    expect([seen.filter(({ method }) => CREATES.includes(method)).length, seen.filter(({ method }) => !CREATES.includes(method)).length]).toEqual([20, 13]);
  });

  it("follows the one re-point no delegate scan sees: a member merge moves the rows, then posts their transfer", () => {
    // `member-merge-relations.ts` moves `MemberCredit.memberId` through a dynamic delegate, so it is pinned here by text.
    expect(readFileSync(join(ROOT, "src/lib/member-merge-relations.ts"), "utf8")).toContain('spec("MemberCredit", "member", "memberId", "move")');
    const merge = "src/lib/member-merge.ts";
    const posters = [...scanFile(merge, readFileSync(join(ROOT, merge), "utf8")).uses].filter(([, made]) => made.has("postMemberCreditMergeTransfer"));
    expect(posters.map(([, made]) => made.get("postMemberCreditMergeTransfer"))).toEqual([1]);
  });

  it("FAILS on a create in a file it does not list", () => {
    expect(problems(new Map([...sources, ["src/lib/new-writer.ts", "export async function gift(tx) { await tx.memberCredit.create({ data }); }"]])))
      .toEqual(["src/lib/new-writer.ts#gift create: 1 found, 0 classified as posting or metadata-only"]);
  });

  it("FAILS on a second create, an upsert and a delete in a listed function", () => {
    const add = (write: string) => edited("src/lib/member-credit-age-up.ts", "if (input.journal) {", `await tx.memberCredit.${write}({ where, data }); if (input.journal) {`);
    expect(add("create")).toEqual([expect.stringContaining("postAgeUpCreditLot create: 2 found, 1 classified")]);
    expect(add("upsert")).toEqual([expect.stringContaining("postAgeUpCreditLot upsert")]);
    expect(add("deleteMany")).toEqual([expect.stringContaining("postAgeUpCreditLot deleteMany")]);
  });

  it("FAILS when a door call is removed, from the writer or from the function that posts for it", () => {
    expect(edited("src/lib/member-credit-age-up.ts", "await postMemberCreditGrant(", "await skipIt(")).toHaveLength(1);
    expect(edited(CREDIT, "await postMemberCreditDeduction(", "await skipIt(")).not.toEqual([]);
    expect(edited(CREDIT, "await postApprovedAdjustment(", "await skipIt(")).not.toEqual([]);
    expect(edited(REPAIRS, "await postRepairedAppliedCredit(tx, journal", "await skipIt(tx, journal")).toHaveLength(1);
    expect(edited("src/lib/own-money-receipt-recovery.ts", "await postMemberCreditGrantReversal(", "await skipIt(")).toHaveLength(1);
  });

  it("FAILS on a new caller of a writer whose callers post for it", () => {
    expect(problems(new Map([...sources, ["src/lib/new-caller.ts", "export async function take(tx) { await writeNotelessCreditDeduction(tx, {}); }"]])))
      .toEqual([expect.stringContaining("src/lib/new-caller.ts#take calls writeNotelessCreditDeduction")]);
  });

  it("FAILS on a caller that gives a writer no journal, which would commit credit the journal never hears of", () => {
    expect(problems(new Map([...sources, ["src/lib/silent.ts", 'export const give = (tx) => createCancellationCredit(tx, "ana", 100, "booking");']])))
      .toEqual(["src/lib/silent.ts#give calls createCancellationCredit with no journal, so the credit row it writes is never posted"]);
  });

  it("FAILS on a caller that gives no journal to a function handing one on, and to a function handing it to that", () => {
    const wrapped = 'export function handOnTwice(input: { journal?: J }) { return handOnOnce({ journal: input.journal }); } export function handOnOnce(input: { journal?: J }) { return giveBackAppliedCredit({ journal: input.journal }, tx); }';
    expect(problems(new Map([...sources, ["src/lib/wrap.ts", wrapped], ["src/lib/silent.ts", "export const a = () => handOnTwice({}); export const b = () => clampAppliedCreditToBookingPrice({ bookingId }, tx);"]])))
      .toEqual([expect.stringContaining("silent.ts#a calls handOnTwice with no journal"), expect.stringContaining("silent.ts#b calls clampAppliedCreditToBookingPrice with no journal")]);
  });

  it.each([
    ["a value", 'import { writeNotelessCreditDeduction } from "./x"; export const take = writeNotelessCreditDeduction;'],
    ["its own call method", 'import { writeNotelessCreditDeduction } from "./x"; export const take = (tx) => writeNotelessCreditDeduction.call(null, tx, {});'],
    ["a string key", 'import * as r from "./x"; export const take = (tx) => r["writeNotelessCreditDeduction"](tx, {});'],
    ["a renamed import of a function that hands a journal on", 'import { clampAppliedCreditToBookingPrice as writeNotelessCreditDeduction } from "./x";', "clampAppliedCreditToBookingPrice"],
    ["a renamed import", 'import { writeNotelessCreditDeduction as w } from "./x"; export const take = (tx) => w(tx, {});'],
    ["a module object", 'import * as r from "./x"; export const take = (tx) => r.writeNotelessCreditDeduction(tx, {});'],
    ["a dynamic import", 'export const take = async (tx) => (await import("./x")).writeNotelessCreditDeduction(tx, {});'],
    ["a renamed destructuring", 'export const take = async (tx) => { const { writeNotelessCreditDeduction: w } = await import("./x"); return w(tx, {}); };'],
    ["a renamed re-export", 'export { writeNotelessCreditDeduction as take } from "./x";'],
  ])("FAILS on a writer reached through %s", (_form, source, name = "writeNotelessCreditDeduction") => {
    expect(problems(new Map([...sources, ["src/lib/hidden.ts", source]]))).toContainEqual(expect.stringContaining(`reaches ${name} other than by its own name`));
  });

  it("FAILS on a second hand-over inside a caller that posts for one", () => {
    expect(edited("src/lib/own-money-receipt-recovery.ts", "const withdrawal = await writeNotelessCreditDeduction(tx, {", "await writeNotelessCreditDeduction(tx, {} as never); const withdrawal = await writeNotelessCreditDeduction(tx, {"))
      .toEqual([expect.stringContaining("calls writeNotelessCreditDeduction 2 times and posts for one")]);
  });

  it("FAILS on another column in a metadata-only update, and on the delegate taken as a value", () => {
    expect(edited("src/lib/xero-admin-grant-credit-note.ts", "data: { xeroCreditNoteId: noteId }", "data: { xeroCreditNoteId: noteId, memberId: creditId }")).toHaveLength(2);
    expect(problems(new Map([...sources, ["src/lib/alias.ts", "export const credits = (tx) => { const rows = tx.memberCredit; return rows.create({ data }); };"]])))
      .toEqual([expect.stringContaining("src/lib/alias.ts: 1 mention(s) of memberCredit")]);
  });
});
