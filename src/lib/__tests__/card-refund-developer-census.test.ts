import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { relativeSource, sourceFiles } from "@/lib/__tests__/support/booking-guest-night-writer-scan";
import { stripComments } from "@/lib/__tests__/support/strip-comments";
import * as copy from "@/lib/card-refund-repair-copy";
import { CENSUS_TIMEOUT_MS } from "@/test/census-timeout";

/**
 * #5268: THE CENSUS OF EVERY STATE IN WHICH STUCK STATES SENDS A PERSON TO A
 * DEVELOPER OVER A CARD REFUND STRIPE GAVE UP ON.
 *
 * Three things are held together here, so none can drift from the others:
 *
 * 1. THE SOURCE. Every sentence in the tree that asks for a developer lives in
 *    a reviewed file. The card refund ones live in one module
 *    (`card-refund-repair-copy.ts`), and each names one procedure of the
 *    written repair. A new "ask a developer" anywhere fails here until it is
 *    reviewed.
 * 2. THE GUIDE. `docs/guides/stuck-states.md` carries the census table. Every
 *    sentence the copy module exports is quoted in it, on a row naming the
 *    same procedure, and the guide never says "ask a developer" without
 *    linking the written repair.
 * 3. THE PROCEDURES. `docs/MAINTENANCE.md` has the section the sentences name,
 *    with procedures A, B and C and the dry-run and apply commands.
 */

const ROOT = process.cwd();
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");

const ASKS_A_DEVELOPER = /\bask(?:s|ed|ing)? a developer\b/i;

/** The one home of a card refund sentence that asks for a developer. */
const COPY_MODULE = "src/lib/card-refund-repair-copy.ts";

/**
 * Every other file with a sentence asking for a developer, and why it is not a
 * state of a card refund on Stuck States. Reviewed for #5268.
 */
const REVIEWED_ELSEWHERE: Record<string, string> = {
  "src/lib/payment-net-collected.ts": "Reports: the Net Collected warning about an additional payment with no captured record. No card refund.",
  "src/lib/contextual-help/admin/finance.ts": "The help text describing that same Net Collected warning.",
  "src/lib/xero-failure-explanation.ts": "Xero Operations: what to do with a failed Xero request. No card refund.",
  "src/lib/xero-inbound/credit-note-repairs.ts": "Xero inbound: a failed credit note event whose allocation was put back in Xero after the member got the credit back. No card refund.",
  "src/lib/recovery-unretryable-cause.ts":
    "The officers' email about a card REQUEST Stripe filed under another payment: money owed to the club, not a refund, and never shown on a Stuck States row.",
};

/** A sentence of the copy module, what the guide's census table quotes of it, and the procedure it names (null: nobody's repair). */
const CENSUS: Record<string, { quoted: string; procedure: copy.DeadCardRefundRepairProcedure | null }> = {
  SUPERSEDED_CHARGE_GAP_CLOSE_REFUSAL: { quoted: "This superseded payment's refund no longer matches what its charge still holds", procedure: "A" },
  SUPERSEDED_PAYMENT_GAP_CLOSE_REFUSAL: { quoted: "its payment as a whole reads as holding less than both this refund and its charge", procedure: "C" },
  SUPERSEDED_CHARGE_GAP_HINT: { quoted: "Paid another way cannot close it either, so", procedure: "A" },
  SUPERSEDED_PAYMENT_SHORT_HINT: { quoted: "Paid another way cannot close it either, because its payment as a whole reads as holding less than both this refund and its charge", procedure: "C" },
  NOTHING_OWED_NO_REFUND_MATCHED_REFUSAL: { quoted: "No Stripe refund on this payment is matched to this card refund", procedure: "B" },
  HELD_ROW_ALREADY_PAID_ADVICE: { quoted: "never use Paid another way: close it with Nothing left owed where Stuck States offers that", procedure: null },
  HELD_ROW_NOTHING_LEFT_OWED_ADVICE: { quoted: "If nothing is left owed, there is nothing to close there", procedure: "B" },
  EXHAUSTED_CARD_REFUND_NOT_LISTED_HINT: { quoted: "Nothing is left owed on it, so no button closes it", procedure: "B" },
  DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL: { quoted: "This card refund is recorded against a different booking from its payment, which should not happen", procedure: "C" },
  GROUP_CARD_REFUND_NOT_THIS_INTENT_REFUSAL: { quoted: "This refund does not match the group organiser's card payment", procedure: "C" },
  GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH: { quoted: "This old whole-group refund's saved split no longer matches its cancelled bookings, and it cannot be divided between them", procedure: "C" },
  GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT: { quoted: "Stripe holds a refund for this amount on the organiser's card that cannot be told apart from this refund", procedure: "C" },
  GROUP_CARD_REFUND_LEGACY_OTHER_LIVE: { quoted: "Stripe holds another refund on the organiser's card", procedure: "C" },
  DEAD_CARD_REFUND_WRONG_BUTTON_REFUSAL: { quoted: "This card refund is not settled with this button. Refresh the list and use the buttons shown on its row", procedure: null },
  ORGANISER_CARD_REFUND_WRONG_BUTTON_REFUSAL: { quoted: "This refund comes out of the group organiser's card payment. Refresh the list and use Try the card again or Paid another way on its own row", procedure: null },
};

/** Names in the copy module that are not a sentence shown about a stuck row. */
const NOT_A_ROW_SENTENCE = new Set(["DEAD_CARD_REFUND_REPAIR_SECTION", "DEAD_CARD_REFUND_REPAIR_COMMAND", "DEAD_CARD_REFUND_REPAIR_CLOSED_MARKER", "NOTHING_LEFT_OWED_MARKER"]);

const sentences = Object.entries(copy).filter((entry): entry is [string, string] => typeof entry[1] === "string" && !NOT_A_ROW_SENTENCE.has(entry[0]));

/** GitHub's anchor for a heading: lower case, punctuation dropped, spaces to hyphens. */
const anchorOf = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9 -]/g, "").replace(/ /g, "-");

const REPAIR_HEADING = `${copy.DEAD_CARD_REFUND_REPAIR_SECTION} (#5268)`;
const GUIDE_HEADING = "Card refunds that ask for a developer";

/** One `###` section of a document: from its heading to the next heading of that level or above. */
function sectionOf(document: string, heading: string): string {
  const start = document.indexOf(`\n### ${heading}\n`);
  if (start < 0) return "";
  const rest = document.slice(start + 1);
  const end = rest.slice(1).search(/\n#{2,3} /);
  return end < 0 ? rest : rest.slice(0, end + 1);
}

describe("the source: who asks for a developer (#5268)", () => {
  it(
    "MUTATION: every sentence asking for a developer is in a reviewed file, and a card refund's only in the copy module",
    () => {
      const found = sourceFiles()
        .filter((file) => ASKS_A_DEVELOPER.test(stripComments(readFileSync(file, "utf8"))))
        .map(relativeSource)
        .sort();
      expect(found).toEqual([COPY_MODULE, ...Object.keys(REVIEWED_ELSEWHERE)].sort());
    },
    CENSUS_TIMEOUT_MS,
  );

  it("no reviewed exclusion is a card refund module", () => {
    for (const file of Object.keys(REVIEWED_ELSEWHERE)) expect(file).not.toMatch(/card-refund/);
  });

  it("MUTATION: every sentence the copy module exports is in the census, with the procedure it names", () => {
    expect(sentences.map(([name]) => name).sort()).toEqual(Object.keys(CENSUS).sort());
    for (const [name, sentence] of sentences) {
      const { quoted, procedure } = CENSUS[name];
      expect(sentence, name).toContain(quoted);
      expect(sentence, name).not.toMatch(/reconcile/i);
      if (procedure === null) {
        expect(sentence, name).not.toMatch(/developer|procedure/i);
      } else {
        expect(sentence, name).toMatch(ASKS_A_DEVELOPER);
        expect(sentence, name).toContain(copy.deadCardRefundRepairPointer(procedure));
        expect(sentence.match(/procedure [ABC] of/g), name).toHaveLength(1);
      }
    }
  });
});

describe("the guide: the census table in docs/guides/stuck-states.md", () => {
  const guide = read("docs/guides/stuck-states.md");
  const census = sectionOf(guide, GUIDE_HEADING);
  const rows = census.split("\n").filter((line) => line.startsWith("| "));

  it("has the census section, linking the written repair's section", () => {
    expect(census).not.toBe("");
    expect(census).toContain(`(../MAINTENANCE.md#${anchorOf(REPAIR_HEADING)})`);
    expect(census).toMatch(/dry run first/);
    expect(census).toMatch(/never moves money/);
    expect(census).toMatch(/never writes to Xero/);
  });

  it("MUTATION: never says not to use Paid another way before it says to record a bank transfer nobody has recorded (#5535)", () => {
    expect(copy.HELD_ROW_ALREADY_PAID_ADVICE).toMatch(/no card refund records that money yet, do not pay it again: record it with Paid another way\. If one transfer paid more than one card refund, record on each only its own share\. If it was for only part and they are still short, write it in Comments on the member's record now, .* choose that the club keeps the rest\. .*never use Paid another way/);
    // A list's bullets, each on one line: both lists of the guide that say when never to use it, and the repair's own text.
    const flat = (document: string) => document.replace(/\n(?![\n|#-])\s*/g, " ").split("\n");
    const bullets = flat(guide).filter((line) => line.startsWith("- "));
    const never = bullets.flatMap((line, at) => (line.includes("never use **Paid another way**") ? [at] : []));
    expect(never).toHaveLength(2);
    for (const at of never) {
      expect(bullets[at]).toContain("including by a transfer another row records:");
      expect(bullets.slice(at - 2, at).join(" ")).toMatch(/no row records that money:\*\* do not pay it again\. Record it with \*\*Paid another way\*\*\. If one transfer paid more than one row, record on each only its own share.* still short, write it in \*\*Comments\*\* .*\*\*The club keeps the rest\*\*/);
    }
    expect(flat(read("docs/MAINTENANCE.md")).find((line) => line.includes("never **Paid another way**: it stays in Refunds owed"))).toContain("no row records it, the officer records it with **Paid another way**");
  });

  it("MUTATION: quotes every sentence on a row that names the same procedure and says whether it can still happen", () => {
    for (const [name, { quoted, procedure }] of Object.entries(CENSUS)) {
      const row = rows.find((line) => line.includes(quoted));
      expect(row, `${name} is not quoted in the census table`).toBeDefined();
      // What you see | How it gets there | Can it still happen? | What settles it
      const cells = (row ?? "").split("|").slice(1, -1).map((cell) => cell.trim());
      expect(cells, name).toHaveLength(4);
      for (const cell of cells) expect(cell, name).not.toBe("");
      if (procedure === null) expect(cells[3], name).toMatch(/Nobody's repair/);
      else expect(cells[3], name).toMatch(new RegExp(`\\*\\*procedure ${procedure}\\*\\*`, "i"));
    }
  });

  it("the state no writer makes says it cannot happen, and the one that waits for other work names it: #4361 stage 3", () => {
    const cellsOf = (name: string) => (rows.find((line) => line.includes(CENSUS[name].quoted)) ?? "").split("|").slice(1, -1).map((cell) => cell.trim());
    expect(cellsOf("DEAD_CARD_REFUND_OTHER_BOOKING_REFUSAL")[2]).toBe("No");
    expect(cellsOf("GROUP_CARD_REFUND_UNKEYED_SAME_AMOUNT").join(" ")).toContain("#4361 stage 3");
  });

  it("#5631: an out-of-date whole-group split waits for no other work; only one that cannot be divided goes to procedure C and the owner", () => {
    const row = rows.find((line) => line.includes(CENSUS.GROUP_CARD_REFUND_LEGACY_PLAN_MISMATCH.quoted)) ?? "";
    expect(row).toMatch(/divides the refund/);
    expect(row).toMatch(/\*\*Procedure C\*\*.*owner/);
    for (const doc of [guide, read("docs/MAINTENANCE.md"), read("docs/invariants/payment-and-settlement.md")]) {
      expect(doc.replace(/\s+/g, " ")).not.toMatch(/until #5631|#5631 (?:will|ships)|until that ships nothing closes/i);
    }
  });

  it("MUTATION: never says to ask a developer without linking the written repair, and never 'reconcile it'", () => {
    const flat = guide.replace(/\s+/g, " ");
    const asks = [...flat.matchAll(/\bask(?:s|ed|ing)? a developer\b/gi)];
    expect(asks.length).toBeGreaterThan(0);
    for (const ask of asks) {
      const after = flat.slice(ask.index, ask.index + 220);
      expect(after, after).toMatch(/\(#card-refunds-that-ask-for-a-developer\)|\(\.\.\/MAINTENANCE\.md#repair-a-card-refund-stuck-states-cannot-settle-5268\)/);
    }
    expect(flat).not.toMatch(/developer to reconcile/i);
    expect(anchorOf(GUIDE_HEADING)).toBe("card-refunds-that-ask-for-a-developer");
  });
});

describe("the procedures: docs/MAINTENANCE.md", () => {
  const maintenance = read("docs/MAINTENANCE.md");
  const section = sectionOf(maintenance, REPAIR_HEADING);

  it("has the section the sentences name, with the rule and procedures A, B and C", () => {
    expect(section).not.toBe("");
    expect(section).toContain("**The tool never moves money and never writes to Xero**");
    for (const procedure of ["A", "B", "C"]) expect(section).toMatch(new RegExp(`\\n#### Procedure ${procedure}: `));
    expect(section).toContain("(guides/stuck-states.md#card-refunds-that-ask-for-a-developer)");
  });

  it("gives the dry run and the apply of each writing procedure, and no apply for C", () => {
    const command = copy.DEAD_CARD_REFUND_REPAIR_COMMAND;
    for (const procedure of ["A", "B"]) {
      expect(section).toContain(`${command} --operation <id> --procedure ${procedure}\n`);
      expect(section).toContain(`${command} --operation <id> --procedure ${procedure} --apply --actor <member id> --note "<why>"`);
    }
    expect(section).toContain(`${command} --booking <booking id>`);
    expect(section).not.toMatch(/--procedure C --apply/);
    expect(section).toMatch(/Every run is a dry run unless `--apply` is given/);
    expect(read("package.json")).toContain(`"${command.replace("pnpm run ", "")}":`);
  });

  it("no card refund section of the maintenance guide says to 'reconcile' a row by hand", () => {
    for (const heading of [REPAIR_HEADING, "A card refund held after a Stripe check (#4359)"]) {
      const text = sectionOf(maintenance, heading);
      expect(text, heading).not.toBe("");
      expect(text.replace(/\s+/g, " "), heading).not.toMatch(/developer to reconcile/i);
    }
  });

  it("the invariant entry links the same section", () => {
    expect(read("docs/invariants/payment-and-settlement.md")).toContain(`(../MAINTENANCE.md#${anchorOf(REPAIR_HEADING)})`);
  });
});
