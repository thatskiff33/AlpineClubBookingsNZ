import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { earlierGrant } from "./support/earlier-grants";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { conversionRoom, duplicateAdvice, namedDeductionCapCents, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import type { DocumentOverlapMark, GrantOverlapMark } from "@/lib/xero-cash-credit-earlier-grants";

/**
 * ALP-1205 (`INV-PAY-187`): officers answer duplicates in any order, from
 * seeded random sequences of ordinary deductions, marks (for money that left
 * Xero, for money that never did, and by mistake), named deductions, fees,
 * bookings and money resolved in Xero by hand. There is one overpayment, or two
 * that one grant covers. The real room, advice and caps decide what each step
 * may be. The model alone knows the truth: how much the member is really
 * credited twice.
 *
 * - The page never asks for more than the truth and what an officer can point
 *   to explain: a duplicate still credited twice, an ordinary deduction off
 *   other credit, or held-back money settled in Xero, less what is marked.
 *   (On one overpayment: with two, the page lists the grant beside each.)
 * - Following the page always ends: nothing is asked, and the member holds
 *   exactly what is theirs. No entry is left that nobody can clear.
 * - What goes back is worked out from the history alone ({@link History}), by
 *   the rules the guide gives and no others: a rule missing from the guide
 *   is not followed, and the member then ends with the wrong credit.
 * - A mark is only blamed for money still in Xero when some marked money is,
 *   even while a booking's use is not recorded yet.
 *
 * Credit put back beside an overpayment the grant does not cover, or as
 * goodwill beside a receipt, is in
 * `xero-cash-credit-duplicate-warnings.realdb.test.ts`.
 *
 * Left out, as limits `INV-PAY-187` states: deductions off the grant's own
 * credit after it is answered, and settling the held-back part before the
 * rest is converted.
 */
const $ = 100;

/** The rules of the sum, each followed only if the guide the page sends the officer to states it. */
const GUIDE = readFileSync("docs/guides/xero.md", "utf8");
const TOLD = GUIDE.slice(GUIDE.indexOf("#### When one document needs both\n"), GUIDE.indexOf("#### Marking an overlap as sorted in Xero\n")).replace(/\s+/g, " ");
const RULES = {
  convertedAgainOnce: TOLD.includes("it was deducted and then converted again"),
  settledOnce: TOLD.includes("if the app took it off for a refund, a fee or a booking and finance then settled that in Xero."),
  convertFirst: TOLD.includes("first convert what was never converted there and the page now offers, then do one sum"),
  oneSum: TOLD.includes("do one sum for those documents together."),
  belowZero: TOLD.includes("If the answer is below zero, deduct that much with an ordinary deduction."),
};

function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const total = <T>(items: readonly T[], of: (item: T) => number) => items.reduce((sum, item) => sum + of(item), 0);

type MarkReason = "settled" | "ordinary" | "mistake";

/** What an officer can read about one overpayment: its total, and each kind of line in the credit history and in Xero. */
interface History {
  readonly total: number;
  /** Every conversion, a second one of the same credit included. */
  converted: number;
  /** Of those, conversions of credit that had been deducted. */
  convertedAgain: number;
  /** Held-back money finance settled by paying the member, who then has it twice. */
  paidBack: number;
  /** Credit deducted for a fee, which finance then settled in Xero, or has not yet. */
  feesSettled: number;
  feesOpen: number;
}

interface Overpayment extends History {
  /** Never converted and covered by no grant: still to be converted for the member. */
  open: number;
  free: number;
  /** Ordinary deductions of the duplicate that took this overpayment's credit, not given back. */
  ordinaryHere: number;
  /** Held-back money finance settled in Xero, and named deductions it resolved there. */
  settled: number;
  namedResolved: number;
  onBookings: number;
  unrecorded: number;
  unrecordedLeftXero: boolean;
}

const overpayment = (converted: number, unconverted: number, open: number): Overpayment => ({
  total: converted + unconverted, converted, convertedAgain: 0, paidBack: 0, feesSettled: 0, feesOpen: 0, open, free: converted, ordinaryHere: 0,
  settled: 0, namedResolved: 0, onBookings: 0, unrecorded: 0, unrecordedLeftXero: false,
});

class Member {
  goodwill = 0;
  /** Every deduction for the duplicate, ordinary or by name, and what was put back of them. */
  deducted = 0;
  putBack = 0;
  /** Ordinary deductions of the duplicate that took other credit, not given back. */
  ordinaryElsewhere = 0;
  /** Per grant, what deductions naming it took from each overpayment. */
  readonly named: number[][];
  marks: Array<{ grant: number; at: number; cents: number; reason: MarkReason }> = [];
  private lastNamed = 0;

  /** `excess`: really credited twice, the truth no screen shows. */
  constructor(readonly documents: readonly Overpayment[], readonly grants: readonly number[], public excess: number) {
    this.named = grants.map(() => documents.map(() => 0));
  }

  get shared() {
    return this.documents.length > 1;
  }

  namedAt(at: number) {
    return total(this.named, (cents) => cents[at]!);
  }

  get namedTotal() {
    return total(this.documents.map((_, at) => this.namedAt(at)), (cents) => cents);
  }

  markedAt(at: number, reason?: MarkReason) {
    return total(this.marks.filter((mark) => mark.at === at && (!reason || mark.reason === reason)), ({ cents }) => cents);
  }

  /** Free of its own credit, and what finance can resolve in Xero without touching credit the member still holds. */
  openInXero(at: number) {
    const paid = this.documents[at]!;
    return paid.total - paid.settled - paid.namedResolved - paid.feesSettled - paid.onBookings - paid.unrecorded - paid.free;
  }

  page(at: number) {
    const paid = this.documents[at]!;
    const remainingCents = this.openInXero(at) + paid.free + (paid.unrecordedLeftXero ? 0 : paid.unrecorded);
    const document = { id: `document-${at}`, kind: "OVERPAYMENT" as const, documentDate: null, totalCents: paid.total, remainingCents };
    const overlap = (amountCents: number): GrantOverlapMark => ({ requestId: "request", amountCents, pending: false, document });
    const earlierGrants = this.grants.map((amountCents, index) => {
      const [namedCents, namedHereCents] = [total(this.named[index]!, (cents) => cents), this.named[index]![at]!];
      return earlierGrant(amountCents, {
        requestId: `grant-${index}`,
        roomCents: amountCents - (namedCents - namedHereCents),
        adviceCents: amountCents - namedCents,
        namedHereCents,
        marks: this.marks.filter((mark) => mark.grant === index).map((mark) => overlap(mark.cents)),
        namedDeductions: namedCents > 0 ? [overlap(namedCents)] : [],
      });
    });
    const backing: XeroCashCreditBacking = {
      freeCentsByMember: new Map([["m1", paid.free]]), unallocatedHeldCents: paid.unrecorded, deductedCents: paid.ordinaryHere + paid.feesSettled + paid.feesOpen + this.namedAt(at),
      expectedInXeroCents: paid.total - this.markedAt(at) - paid.onBookings, lastSliceChangeAt: null, returningCents: 0, earlierGrants,
      overlapMarks: this.marks.filter((mark) => mark.at === at).map((mark): DocumentOverlapMark => ({ mark: overlap(mark.cents), grant: earlierGrants[mark.grant]! })),
      appReceipt: false, receiptPendingOnContact: false, possibleReceiptDuplicate: false,
    };
    const room = conversionRoom(remainingCents, backing);
    const advice = duplicateAdvice(room, backing);
    return { offered: room.cents, advice, duplicates: advice.approvedGrants.map((duplicate) => ({
      at,
      grant: Number(duplicate.grant.requestId.slice("grant-".length)),
      markable: duplicate.markableCents,
      deductible: namedDeductionCapCents(advice, duplicate, paid.free),
    })) };
  }

  deductByName(grant: number, at: number, cents: number) {
    this.named[grant]![at]! += cents;
    this.documents[at]!.free -= cents;
    this.excess -= cents;
    this.deducted += cents;
    this.lastNamed = at;
  }

  /** An ordinary deduction for the duplicate: off other credit, then off converted credit, oldest first. */
  deductOrdinary(cents: number) {
    let left = cents;
    const take = (free: number) => {
      const taken = Math.min(left, free);
      left -= taken;
      return taken;
    };
    const elsewhere = take(this.goodwill);
    this.goodwill -= elsewhere;
    this.ordinaryElsewhere += elsewhere;
    for (const paid of this.documents) {
      const here = take(paid.free);
      paid.free -= here;
      paid.ordinaryHere += here;
    }
    this.excess -= cents - left;
    this.deducted += cents - left;
    return cents - left;
  }

  putBackAsGoodwill(cents: number) {
    this.ordinaryElsewhere = Math.max(0, this.ordinaryElsewhere - cents);
    this.goodwill += cents;
    this.excess += cents;
    this.putBack += cents;
  }

  /** Convert again what an ordinary deduction took from here. */
  convertAgain(at: number, cents: number) {
    const paid = this.documents[at]!;
    paid.ordinaryHere -= cents;
    paid.free += cents;
    paid.converted += cents;
    paid.convertedAgain += cents;
    this.excess += cents;
    this.putBack += cents;
  }

  /** Convert money that never was. What a grant covers of it is then credited twice. */
  convert(at: number, cents: number) {
    const paid = this.documents[at]!;
    const owed = Math.min(cents, paid.open);
    paid.open -= owed;
    paid.free += cents;
    paid.converted += cents;
    this.excess += cents - owed;
  }

  neverConvertedOffer(at: number) {
    const paid = this.documents[at]!;
    return Math.min(this.page(at).offered, paid.total - (paid.converted - paid.convertedAgain));
  }

  record(paid: Overpayment) {
    paid.onBookings += paid.unrecorded;
    paid.unrecorded = 0;
    paid.unrecordedLeftXero = false;
  }

  /** Finance resolves money in Xero: a named deduction's first or last, as it likes. */
  resolve(at: number, cents: number, namedFirst: boolean) {
    const paid = this.documents[at]!;
    const namedOpen = this.namedAt(at) - paid.namedResolved;
    const named = namedFirst ? Math.min(cents, namedOpen) : Math.max(0, cents - (this.openInXero(at) - namedOpen));
    paid.namedResolved += named;
    paid.settled += cents - named;
    return cents - named;
  }

  /** What may be marked as sorted: settled in Xero, and not by paying the member. */
  sorted(at: number) {
    return this.documents[at]!.settled - this.documents[at]!.paidBack;
  }

  /** All the page can rightly ask for on the one overpayment. A mistaken mark may use up what the grants held beyond its whole total. */
  get explained() {
    const otherMoney = Math.max(0, total(this.grants, (cents) => cents) - this.documents[0]!.total);
    return Math.max(0, this.excess + otherMoney + this.ordinaryElsewhere + this.sorted(0) - this.markedAt(0));
  }

  /**
   * What the officer is told to put back, from the history alone. Untold that a grant on two overpayments is one sum,
   * they do it for the one they last deducted on.
   */
  sumToPutBack() {
    const documents = RULES.oneSum ? this.documents : [this.documents[this.lastNamed]!];
    const converted = total(documents, (paid) => paid.converted - (RULES.convertedAgainOnce ? paid.convertedAgain : 0));
    const paidOrUsed = total(documents, (paid) => paid.paidBack + (RULES.settledOnce ? 0 : paid.feesSettled));
    const duplicate = Math.min(total(this.grants, (cents) => cents) + converted + paidOrUsed - total(documents, (paid) => paid.total), converted + paidOrUsed);
    return this.deducted - duplicate - this.putBack;
  }
}

function start(random: () => number) {
  const upTo = (steps: number) => Math.floor(random() * (steps + 1)) * 50 * $;
  const start = random() < 0.4 ? sharedGrant() : oneOverpayment();
  start.goodwill = upTo(4);
  // Before the grant, some converted credit was deducted by mistake and converted again: the history shows it twice.
  for (const paid of start.documents) {
    if (random() >= 0.3) continue;
    const again = Math.min(paid.free, 50 * $ + upTo(2));
    paid.converted += again;
    paid.convertedAgain += again;
  }
  return start;

  function oneOverpayment() {
    const unconverted = upTo(4);
    const grants = [unconverted + upTo(4), ...(random() < 0.4 ? [upTo(3) + 50 * $] : [])].filter((cents) => cents > 0);
    const paid = overpayment(100 * $ + upTo(8), unconverted, 0);
    // What a grant was for beyond the whole overpayment was other money.
    return new Member([paid], grants, Math.min(total(grants, (cents) => cents), paid.total) - unconverted);
  }
  /** One grant for part of each of two overpayments. */
  function sharedGrant() {
    const parts = [0, 1].map(() => {
      const [converted, unconverted] = [100 * $ + upTo(6), random() < 0.5 ? 0 : upTo(3)];
      return { converted, unconverted, covered: Math.min(converted + unconverted, 50 * $ + upTo(4)) };
    });
    return new Member(
      parts.map(({ converted, unconverted, covered }) => overpayment(converted, unconverted, Math.max(0, unconverted - covered))),
      [total(parts, ({ covered }) => covered)],
      total(parts, ({ unconverted, covered }) => Math.max(0, covered - unconverted)),
    );
  }
}

/** One officer's step, if the page and the truth allow it. Nobody knowingly takes credit that is the member's. */
function step(member: Member, random: () => number): string | null {
  const some = (cents: number) => Math.ceil(random() * (cents / (50 * $))) * 50 * $;
  const at = Math.floor(random() * member.documents.length);
  const paid = member.documents[at]!;
  const { duplicates } = member.page(at);
  const duplicate = duplicates[Math.floor(random() * duplicates.length)];
  switch (Math.floor(random() * 10)) {
    case 0: {
      const cents = some(Math.min(member.excess, member.goodwill));
      if (cents <= 0) return null;
      member.deductOrdinary(cents);
      return `ordinary ${cents} off other credit`;
    }
    case 1: {
      const cents = some(Math.min(member.excess, paid.free));
      if (cents <= 0) return null;
      paid.free -= cents;
      paid.ordinaryHere += cents;
      member.deducted += cents;
      member.excess -= cents;
      return `ordinary ${cents} off converted credit ${at}`;
    }
    case 2: {
      const cents = some(duplicate?.markable ?? 0);
      if (!duplicate || cents <= 0) return null;
      const reason: MarkReason = cents <= member.sorted(at) - member.markedAt(at, "settled") ? "settled" : cents <= member.ordinaryElsewhere - total(member.marks, (mark) => mark.reason === "ordinary" ? mark.cents : 0) ? "ordinary" : "mistake";
      if (reason === "mistake" && random() < 0.8) return null;
      member.marks.push({ grant: duplicate.grant, at, cents, reason });
      return `mark ${cents} on ${at} (${reason})`;
    }
    case 3: {
      const cents = some(Math.min(duplicate?.deductible ?? 0, member.excess));
      if (!duplicate || cents <= 0) return null;
      member.deductByName(duplicate.grant, at, cents);
      return `named ${cents} on ${at}`;
    }
    case 4: {
      // Settling the held-back part before the rest is converted is a stated limit.
      const cents = paid.open > 0 ? 0 : some(member.openInXero(at) - paid.feesOpen);
      if (cents <= 0) return null;
      const settled = member.resolve(at, cents, random() < 0.5);
      const paidBack = random() < 0.3 ? settled : 0;
      paid.paidBack += paidBack;
      member.excess += paidBack;
      return `resolve ${cents} of ${at} in Xero, ${paidBack} of it paid to the member`;
    }
    case 5: {
      const cents = some(Math.min(paid.free, 100 * $));
      if (cents <= 0 || paid.unrecorded > 0) return null;
      paid.free -= cents;
      paid.unrecorded = cents;
      paid.unrecordedLeftXero = random() < 0.5;
      return `booking ${cents} on ${at}${paid.unrecordedLeftXero ? " already in Xero" : ""}`;
    }
    case 6: {
      const cents = some(Math.min(paid.free, 50 * $));
      if (cents <= 0 || member.marks.length > 0) return null;
      paid.free -= cents;
      const settled = random() < 0.5;
      paid[settled ? "feesSettled" : "feesOpen"] += cents;
      return `fee ${cents} off converted credit ${at}, ${settled ? "" : "not "}settled in Xero`;
    }
    case 7: {
      const cents = some(Math.min(member.page(at).offered, paid.ordinaryHere));
      if (cents <= 0) return null;
      member.convertAgain(at, cents);
      return `convert ${cents} of ${at} again`;
    }
    case 8: {
      const cents = paid.feesOpen;
      if (cents <= 0) return null;
      paid.feesOpen = 0;
      paid.feesSettled += cents;
      return `fee ${cents} of ${at} settled in Xero later`;
    }
    default:
      if (paid.unrecorded === 0) return null;
      member.record(paid);
      return "booking recorded";
  }
}

/**
 * Officers do only what the page and its messages say until it asks for nothing. They deduct by name all it asks, then
 * put back what the deductions took beyond the duplicate: a sum from the history, whatever the member has spent.
 */
function follow(member: Member, log: string[]) {
  const documents = member.documents.map((paid, at) => ({ paid, at }));
  // Told to withdraw a mark made for an ordinary deduction, an officer deducts by name and does not mark it again.
  let withdrawn = false;
  for (let round = 0; round < 60; round += 1) {
    for (const { paid, at } of documents) {
      if (paid.unrecorded > 0) member.record(paid);
      if (paid.open === 0 && (!member.shared || paid.ordinaryHere === 0) && member.openInXero(at) > paid.feesOpen) member.resolve(at, member.openInXero(at) - paid.feesOpen, true);
    }
    const pages = documents.map(({ at }) => member.page(at));
    const duplicates = pages.flatMap((page) => page.duplicates);
    const asking = pages.some(({ advice }) => advice.approvedCents > 0);
    if (!asking) {
      // An ordinary deduction alone is answered by a mark, or by its own credit going: no sum is asked for.
      if (member.namedTotal === 0) return true;
      const unconverted = RULES.convertFirst ? documents.find(({ at }) => member.neverConvertedOffer(at) > 0) : undefined;
      if (unconverted) {
        const cents = member.neverConvertedOffer(unconverted.at);
        member.convert(unconverted.at, cents);
        log.push(`follow: convert ${cents} of ${unconverted.at}, never converted`);
        continue;
      }
      let sum = member.sumToPutBack();
      if (sum === 0) return true;
      if (sum < 0) {
        const taken = RULES.belowZero ? member.deductOrdinary(-sum) : 0;
        if (taken === 0) return true;
        log.push(`follow: below zero, ordinary ${taken}`);
        continue;
      }
      for (const { paid, at } of documents) {
        const cents = Math.min(sum, paid.ordinaryHere, member.page(at).offered);
        if (cents <= 0) continue;
        member.convertAgain(at, cents);
        log.push(`follow: put back ${cents} by converting ${at} again`);
        sum -= cents;
      }
      if (sum > 0) {
        member.putBackAsGoodwill(sum);
        log.push(`follow: put back ${sum}`);
      }
      continue;
    }
    // Settled in Xero, or an ordinary deduction took the whole duplicate off other credit, until a deduction names it.
    const settled = duplicates.find(({ at, markable }) => markable > 0 && member.sorted(at) > member.markedAt(at, "settled"));
    const ordinaryUnmarked = member.ordinaryElsewhere - total(member.marks, (mark) => mark.reason === "ordinary" ? mark.cents : 0);
    const ordinary = !withdrawn && member.excess === 0 && member.namedTotal === 0 && ordinaryUnmarked > 0 ? duplicates.find(({ markable }) => markable > 0) : undefined;
    const marking = settled ?? ordinary;
    if (marking) {
      const cents = Math.min(marking.markable, settled ? member.sorted(marking.at) - member.markedAt(marking.at, "settled") : ordinaryUnmarked);
      member.marks.push({ grant: marking.grant, at: marking.at, cents, reason: settled ? "settled" : "ordinary" });
      log.push(`follow: mark ${cents} on ${marking.at} (${settled ? "settled" : "ordinary"})`);
      continue;
    }
    const duplicate = duplicates.find(({ deductible }) => deductible > 0);
    if (duplicate) {
      member.deductByName(duplicate.grant, duplicate.at, duplicate.deductible);
      log.push(`follow: named ${duplicate.deductible} on ${duplicate.at}`);
      continue;
    }
    // "If the mark was a mistake, withdraw it. If it was made because of an ordinary deduction, withdraw it, then..."
    const mark = member.marks.find(({ reason }) => reason === "mistake") ?? member.marks.find(({ reason }) => reason === "ordinary");
    if (!pages.some(({ advice }) => advice.deductionLimit === "MARK_STILL_IN_XERO") || !mark) return false;
    member.marks = member.marks.filter((other) => other !== mark);
    withdrawn = true;
    log.push(`follow: withdraw ${mark.cents} (${mark.reason})`);
  }
  return false;
}

describe("duplicates answered in any order (INV-PAY-187)", () => {
  it("never asks twice for the same money, never leaves an entry nobody can clear, and the sum the officer is told puts back exactly what is the member's", () => {
    const seen = { named: 0, limited: 0, marked: 0, putBack: 0, belowZero: 0, sharedPutBack: 0, neverConverted: 0, convertedAgain: 0, twiceInHistory: 0, fee: 0, feeNotSettled: 0 };
    for (let seed = 1; seed <= 10_000; seed += 1) {
      const random = seeded(seed);
      const member = start(random);
      const log = [`${member.documents.map((paid) => `${paid.free} converted of ${paid.total}${paid.convertedAgain ? `, ${paid.convertedAgain} of it twice` : ""}`).join(" beside ")}, grants ${member.grants.join(" and ")}, other credit ${member.goodwill}`];
      for (let count = 0; count < 10; count += 1) {
        const done = step(member, random);
        if (!done) continue;
        log.push(done);
        for (const [at, paid] of member.documents.entries()) {
          const { advice } = member.page(at);
          if (!member.shared && paid.unrecorded === 0) expect(advice.approvedCents, `seed ${seed}: ${log.join("; ")}`).toBeLessThanOrEqual(member.explained);
          if (advice.deductionLimit === "MARK_STILL_IN_XERO") expect(member.markedAt(at), `seed ${seed}: a mark blamed for a booking's use: ${log.join("; ")}`).toBeGreaterThan(paid.settled);
          seen.limited += advice.deductionLimit === "MARK_STILL_IN_XERO" || advice.markLimited ? 1 : 0;
        }
      }
      expect(follow(member, log), `seed ${seed} stuck: ${log.join("; ")}`).toBe(true);
      const holds = member.goodwill + total(member.documents, (paid) => paid.free);
      // Money no grant covers that stayed unconverted is in the sum already, so finance settles it without paying it out.
      const wrong = member.excess - total(member.documents, (paid) => paid.open);
      if (member.namedTotal > 0) {
        expect(wrong, `seed ${seed} short: ${log.join("; ")}`).toBeGreaterThanOrEqual(0);
        // Converted after the sum, it would reach the member on top of what the sum gave back.
        for (const at of member.documents.keys()) expect(member.neverConvertedOffer(at), `seed ${seed} never converted, still offered on ${at}: ${log.join("; ")}`).toBe(0);
        if (holds > 0) expect(wrong, `seed ${seed} not settled: ${log.join("; ")}`).toBe(0);
      }
      const did = (text: string) => log.some((line) => line.startsWith(text)) ? 1 : 0;
      const sums = member.namedTotal > 0;
      seen.named += sums ? 1 : 0;
      seen.marked += member.marks.length > 0 ? 1 : 0;
      seen.putBack += did("follow: put back");
      seen.belowZero += did("follow: below zero");
      seen.sharedPutBack += member.shared ? did("follow: put back") : 0;
      seen.neverConverted += did("follow: convert");
      seen.convertedAgain += log.some((line) => /convert(ing)? .*again$/.test(line)) ? 1 : 0;
      seen.twiceInHistory += sums && member.documents.some((paid) => paid.convertedAgain > 0) ? 1 : 0;
      seen.fee += sums && member.documents.some((paid) => paid.feesSettled > 0) ? 1 : 0;
      seen.feeNotSettled += sums && member.documents.some((paid) => paid.feesOpen > 0) ? 1 : 0;
    }
    // Every kind of ending is reached often, so a quiet pass means something.
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(100);
  });
});
