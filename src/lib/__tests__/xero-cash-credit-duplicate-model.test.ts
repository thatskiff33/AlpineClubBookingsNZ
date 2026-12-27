import { describe, expect, it, vi } from "vitest";
import { earlierGrant } from "./support/earlier-grants";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

import { conversionRoom, duplicateAdvice, namedDeductionCapCents, type XeroCashCreditBacking } from "@/lib/xero-cash-credit-backing";
import type { DocumentOverlapMark, GrantOverlapMark } from "@/lib/xero-cash-credit-earlier-grants";

/**
 * ALP-1205 (`INV-PAY-187`): officers answer duplicates on one overpayment in
 * any order, from seeded random sequences of ordinary deductions, marks (for
 * money that left Xero, for money that never did, and by mistake), named
 * deductions, bookings and money resolved in Xero by hand. The real room,
 * advice and caps decide what each step may be. The model alone knows the
 * truth: how much the member is really credited twice.
 *
 * - The page never asks for more than the truth and what an officer can point
 *   to explain: a duplicate still credited twice, an ordinary deduction off
 *   other credit, or held-back money settled in Xero, less what is marked.
 * - Following the page always ends: nothing is asked, and the member holds
 *   exactly what is theirs. No entry is left that nobody can clear.
 * - A mark is only blamed for money still in Xero when some marked money is,
 *   even while a booking's use is not recorded yet.
 *
 * It knows one overpayment. Credit put back by converting it again on another
 * one, or as goodwill beside a receipt, is in
 * `xero-cash-credit-duplicate-warnings.realdb.test.ts`.
 *
 * Left out, as limits `INV-PAY-187` states: deductions off the grant's own
 * credit after it is answered, and settling the held-back part before the
 * rest is converted.
 */
const $ = 100;

function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

type MarkReason = "settled" | "ordinary" | "mistake";

class Overpayment {
  /** Never converted, and covered by the grants. */
  readonly total: number;
  free: number;
  /** Really credited twice: the truth no screen shows. */
  excess: number;
  goodwill = 0;
  /** The part of the grants that was also converted, as the credit history shows it. */
  readonly duplicateCents: number;
  /** Every deduction of it, ordinary or by name, less what was put back. */
  takenCents = 0;
  /** Ordinary deductions of the duplicate that took other credit, not given back. */
  ordinaryElsewhere = 0;
  deductedHere = 0;
  /** Held-back money finance settled in Xero, and named deductions it resolved there. */
  settled = 0;
  namedResolved = 0;
  /** What of the held-back money finance settled by paying the member, who then has it twice. */
  paidBack = 0;
  onBookings = 0;
  unrecorded = 0;
  unrecordedLeftXero = false;
  readonly named: number[];
  marks: Array<{ grant: number; cents: number; reason: MarkReason }> = [];

  constructor(converted: number, unconverted: number, readonly grants: readonly number[]) {
    this.total = converted + unconverted;
    this.free = converted;
    this.duplicateCents = grants.reduce((sum, cents) => sum + cents, 0) - unconverted;
    this.excess = this.duplicateCents;
    this.named = grants.map(() => 0);
  }

  get namedTotal() {
    return this.named.reduce((sum, cents) => sum + cents, 0);
  }

  get marked() {
    return this.marks.reduce((sum, mark) => sum + mark.cents, 0);
  }

  get remaining() {
    return this.total - this.settled - this.namedResolved - this.onBookings - (this.unrecordedLeftXero ? this.unrecorded : 0);
  }

  /** What finance can resolve in Xero without touching credit the member still holds. */
  get openInXero() {
    return this.total - this.settled - this.namedResolved - this.onBookings - this.unrecorded - this.free;
  }

  page() {
    const document = { id: "document", kind: "OVERPAYMENT" as const, documentDate: null, totalCents: this.total, remainingCents: this.remaining };
    const overlap = (amountCents: number): GrantOverlapMark => ({ requestId: "request", amountCents, pending: false, document });
    const earlierGrants = this.grants.map((amountCents, index) => earlierGrant(amountCents, {
      requestId: `grant-${index}`,
      adviceCents: amountCents - this.named[index]!,
      namedHereCents: this.named[index]!,
      marks: this.marks.filter((mark) => mark.grant === index).map((mark) => overlap(mark.cents)),
      namedDeductions: this.named[index]! > 0 ? [overlap(this.named[index]!)] : [],
    }));
    const backing: XeroCashCreditBacking = {
      freeCentsByMember: new Map([["m1", this.free]]), unallocatedHeldCents: this.unrecorded, deductedCents: this.deductedHere + this.namedTotal,
      expectedInXeroCents: this.total - this.marked - this.onBookings, lastSliceChangeAt: null, returningCents: 0, earlierGrants,
      overlapMarks: this.marks.map((mark): DocumentOverlapMark => ({ mark: overlap(mark.cents), grant: earlierGrants[mark.grant]! })),
      appReceipt: false, receiptPendingOnContact: false, possibleReceiptDuplicate: false,
    };
    const room = conversionRoom(this.remaining, backing);
    const advice = duplicateAdvice(room, backing);
    return { room, advice, duplicates: advice.approvedGrants.map((duplicate) => ({
      grant: Number(duplicate.grant.requestId.slice("grant-".length)),
      markable: duplicate.markableCents,
      deductible: namedDeductionCapCents(advice, duplicate, this.free),
    })) };
  }

  deductByName(grant: number, cents: number) {
    this.named[grant]! += cents;
    this.free -= cents;
    this.excess -= cents;
    this.takenCents += cents;
  }

  /** Give back what an ordinary deduction took off other credit. */
  putBack(cents: number) {
    this.ordinaryElsewhere -= cents;
    this.goodwill += cents;
    this.excess += cents;
    this.takenCents -= cents;
  }

  record() {
    this.onBookings += this.unrecorded;
    this.unrecorded = 0;
    this.unrecordedLeftXero = false;
  }

  /** Finance resolves money in Xero: a named deduction's first or last, as it likes. */
  resolve(cents: number, namedFirst: boolean) {
    const named = namedFirst ? Math.min(cents, this.namedTotal - this.namedResolved) : Math.max(0, cents - (this.openInXero - (this.namedTotal - this.namedResolved)));
    this.namedResolved += named;
    this.settled += cents - named;
  }

  /** Finance settled the last of it by paying the member. */
  payBack(cents: number) {
    this.paidBack += cents;
    this.excess += cents;
  }

  /** What may be marked as sorted: settled in Xero, and not by paying the member. */
  get sorted() {
    return this.settled - this.paidBack;
  }

  /** All the page can rightly ask for. */
  get explained() {
    return Math.max(0, this.excess + this.ordinaryElsewhere + this.sorted - this.marked);
  }
}

function start(random: () => number) {
  const upTo = (steps: number) => Math.floor(random() * (steps + 1)) * 50 * $;
  const unconverted = upTo(4);
  const grants = [unconverted + upTo(4), ...(random() < 0.4 ? [upTo(3) + 50 * $] : [])].filter((cents) => cents > 0);
  const overpayment = new Overpayment(100 * $ + upTo(8), unconverted, grants);
  overpayment.goodwill = upTo(4);
  return overpayment;
}

/** One officer's step, if the page and the truth allow it. Nobody knowingly takes credit that is the member's. */
function step(paid: Overpayment, random: () => number): string | null {
  const some = (cents: number) => Math.ceil(random() * (cents / (50 * $))) * 50 * $;
  const { duplicates } = paid.page();
  const duplicate = duplicates[Math.floor(random() * duplicates.length)];
  switch (Math.floor(random() * 7)) {
    case 0: {
      const cents = some(Math.min(paid.excess, paid.goodwill));
      if (cents <= 0) return null;
      paid.goodwill -= cents;
      paid.ordinaryElsewhere += cents;
      paid.takenCents += cents;
      paid.excess -= cents;
      return `ordinary ${cents} off other credit`;
    }
    case 1: {
      const cents = some(Math.min(paid.excess, paid.free));
      if (cents <= 0) return null;
      paid.free -= cents;
      paid.deductedHere += cents;
      paid.takenCents += cents;
      paid.excess -= cents;
      return `ordinary ${cents} off converted credit`;
    }
    case 2: {
      const cents = some(duplicate?.markable ?? 0);
      if (!duplicate || cents <= 0) return null;
      const markedAs = (reason: MarkReason) => paid.marks.reduce((sum, mark) => sum + (mark.reason === reason ? mark.cents : 0), 0);
      const reason: MarkReason = cents <= paid.sorted - markedAs("settled") ? "settled" : cents <= paid.ordinaryElsewhere - markedAs("ordinary") ? "ordinary" : "mistake";
      if (reason === "mistake" && random() < 0.8) return null;
      paid.marks.push({ grant: duplicate.grant, cents, reason });
      return `mark ${cents} (${reason})`;
    }
    case 3: {
      const cents = some(Math.min(duplicate?.deductible ?? 0, paid.excess));
      if (!duplicate || cents <= 0) return null;
      paid.deductByName(duplicate.grant, cents);
      return `named ${cents}`;
    }
    case 4: {
      const cents = some(paid.openInXero);
      if (cents <= 0) return null;
      const settledBefore = paid.settled;
      paid.resolve(cents, random() < 0.5);
      const paidBack = random() < 0.3 ? paid.settled - settledBefore : 0;
      paid.payBack(paidBack);
      return `resolve ${cents} in Xero, ${paidBack} of it paid to the member`;
    }
    case 5: {
      const cents = some(Math.min(paid.free, 100 * $));
      if (cents <= 0 || paid.unrecorded > 0) return null;
      paid.free -= cents;
      paid.unrecorded = cents;
      paid.unrecordedLeftXero = random() < 0.5;
      return `booking ${cents}${paid.unrecordedLeftXero ? " already in Xero" : ""}`;
    }
    default:
      if (paid.unrecorded === 0) return null;
      paid.record();
      return "booking recorded";
  }
}

/**
 * Officers do only what the page and its messages say until it asks for nothing. They deduct by name all it asks, then
 * put back what the deductions took beyond the duplicate: a sum from the credit history, whatever the member has spent.
 */
function follow(paid: Overpayment, log: string[]) {
  const markedAs = (reason: MarkReason) => paid.marks.reduce((sum, mark) => sum + (mark.reason === reason ? mark.cents : 0), 0);
  for (let round = 0; round < 40; round += 1) {
    if (paid.unrecorded > 0) paid.record();
    if (paid.openInXero > 0) paid.resolve(paid.openInXero, true);
    const { advice, duplicates } = paid.page();
    if (advice.approvedCents === 0) return true;
    // Spent since: none of it is left to take, which the page says too. An ordinary deduction does the rest.
    if (paid.free === 0) return true;
    const markable = duplicates.find((duplicate) => duplicate.markable > 0);
    const settledUnmarked = paid.sorted - markedAs("settled");
    // An ordinary deduction that took the whole duplicate off is a reason to mark too, until a deduction names it.
    const ordinaryUnmarked = paid.excess === 0 && !advice.markLimited ? paid.ordinaryElsewhere - markedAs("ordinary") : 0;
    if (markable && settledUnmarked + ordinaryUnmarked > 0) {
      const reason: MarkReason = settledUnmarked > 0 ? "settled" : "ordinary";
      const cents = Math.min(markable.markable, settledUnmarked > 0 ? settledUnmarked : ordinaryUnmarked);
      paid.marks.push({ grant: markable.grant, cents, reason });
      log.push(`follow: mark ${cents} (${reason})`);
      continue;
    }
    const duplicate = duplicates.find(({ deductible }) => deductible > 0);
    if (duplicate) {
      paid.deductByName(duplicate.grant, duplicate.deductible);
      log.push(`follow: named ${duplicate.deductible}`);
      const duplicateCents = paid.duplicateCents + paid.paidBack;
      const beyond = paid.takenCents - duplicateCents;
      if (beyond > 0) {
        paid.putBack(beyond);
        expect(paid.excess, `put back too much: ${log.join("; ")}`).toBe(0);
        log.push(`follow: put back ${beyond}`);
      }
      continue;
    }
    // "If the mark was a mistake, withdraw it. If it was made because of an ordinary deduction, withdraw it, then..."
    const mark = paid.marks.find(({ reason }) => reason === "mistake") ?? paid.marks.find(({ reason }) => reason === "ordinary");
    if (advice.deductionLimit !== "MARK_STILL_IN_XERO" || !mark) return false;
    paid.marks = paid.marks.filter((other) => other !== mark);
    log.push(`follow: withdraw ${mark.cents} (${mark.reason})`);
  }
  return false;
}

describe("duplicates answered in any order (INV-PAY-187)", () => {
  it("never asks twice for the same money, and never leaves an entry nobody can clear", () => {
    const seen = { named: 0, limited: 0, marked: 0, putBack: 0 };
    for (let seed = 1; seed <= 6_000; seed += 1) {
      const random = seeded(seed);
      const paid = start(random);
      const log = [`${paid.free} converted of ${paid.total}, grants ${paid.grants.join(" and ")}, other credit ${paid.goodwill}`];
      for (let count = 0; count < 10; count += 1) {
        const done = step(paid, random);
        if (!done) continue;
        log.push(done);
        const { advice } = paid.page();
        if (paid.unrecorded === 0) expect(advice.approvedCents, `seed ${seed}: ${log.join("; ")}`).toBeLessThanOrEqual(paid.explained);
        if (advice.deductionLimit === "MARK_STILL_IN_XERO") expect(paid.marked, `seed ${seed}: a mark blamed for a booking's use: ${log.join("; ")}`).toBeGreaterThan(paid.settled);
        seen.limited += advice.deductionLimit === "MARK_STILL_IN_XERO" || advice.markLimited ? 1 : 0;
      }
      const mistaken = () => paid.marks.some(({ reason }) => reason === "mistake");
      expect(follow(paid, log), `seed ${seed} stuck: ${log.join("; ")}`).toBe(true);
      if (paid.free > 0 && !mistaken()) expect(paid.excess, `seed ${seed} not settled: ${log.join("; ")}`).toBe(0);
      expect(paid.excess, `seed ${seed} short: ${log.join("; ")}`).toBeGreaterThanOrEqual(0);
      seen.named += paid.namedTotal > 0 ? 1 : 0;
      seen.marked += paid.marks.length > 0 ? 1 : 0;
      seen.putBack += log.some((line) => line.startsWith("follow: put back")) ? 1 : 0;
    }
    // Every kind of ending is reached often, so a quiet pass means something.
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(100);
  });
});
