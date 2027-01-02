/**
 * MEMBERS' ACCOUNT CREDIT FROM BEFORE THE LEDGER, MADE BY THE REAL WRITERS (#4521, Ledger M9 part 3): grants, spends,
 * give-backs, restores, deductions, outside spends and merges, each a minute after the last, with the bookings they
 * touch. Left as the live app holds them, journal and all, until `strip` takes the journal and the old ledger's lines
 * away, as a history from before both. For `member-money-back-post-credit*.realdb.test.ts`. Test support only.
 */
import type { Prisma, PrismaClient } from "@prisma/client";
import { expect, vi } from "vitest";

import { releaseMemberJournalsForTeardown } from "@/lib/__tests__/support/booking-financial-history-teardown";
import { cleanHistories, createHistoryBooking, historyNames, seedHistoryFixtures, settleHistoryByCard, stripAllLines } from "@/lib/__tests__/support/booking-ledger-history";
import { CLUB_FORMAT_TEST } from "@/lib/__tests__/support/club-format-fixture";
import type { CreditSeed } from "@/lib/member-money-back-post-credit";
import type { TrialContext } from "@/lib/member-money-back-post-booking";
import type { TrialOutcome } from "@/lib/member-money-back-post-report";
import { formatCents } from "@/lib/utils";

const ROLLED_BACK = "rolled back by the test";

/** Each booking's balance by account, each credit's by lot, and the day of each credit event. */
export async function creditProjection(db: Prisma.TransactionClient, memberIds: readonly string[], bookingIds: readonly string[]) {
  const lines = await db.memberMoneyLine.findMany({ where: { OR: [{ memberId: { in: [...memberIds] } }, { bookingId: { in: [...bookingIds] } }] }, include: { journal: { select: { event: { select: { eventKey: true, effectiveAt: true } } } } } });
  const balances: Record<string, number> = {};
  for (const line of lines) {
    const cents = line.side === "DEBIT" ? line.amountCents : -line.amountCents;
    for (const key of [`${line.bookingId ?? "no booking"} ${line.account}`, ...(line.account === "MEMBER_CREDIT" ? [`credit ${line.creditLotId}`, `member ${line.memberId}`] : [])]) balances[key] = (balances[key] ?? 0) + cents;
  }
  const sorted = (record: Record<string, number | string>) => Object.fromEntries(Object.entries(record).sort(([left], [right]) => (left < right ? -1 : 1)));
  return {
    balances: sorted(Object.fromEntries(Object.entries(balances).filter(([, cents]) => cents !== 0))),
    days: sorted(Object.fromEntries(lines.filter((line) => line.account === "MEMBER_CREDIT").map(({ journal: { event } }) => [event.eventKey.startsWith("reversal:") ? `reversal on ${event.effectiveAt.toISOString()}` : event.eventKey, event.effectiveAt.toISOString()]))),
  };
}

export async function trialContext(): Promise<TrialContext> {
  const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
  return { journal: await resolveBookingMoneyPostingContext(), currency: "NZD", acknowledgements: [], wholeHistory: true, money: (cents) => formatCents(cents, CLUB_FORMAT_TEST) };
}

export class CreditHistory {
  readonly names;
  readonly members: string[] = [];
  readonly bookings: string[] = [];
  private sequence = 0;

  constructor(readonly prisma: PrismaClient, readonly prefix: string) {
    this.names = historyNames(prefix);
  }

  readonly requesterId = () => `${this.prefix}requester`;
  /** The frozen clock moved on a minute: a rule that orders two events is not proved by two of one instant. */
  tick(): void {
    vi.setSystemTime(new Date(Date.now() + 60_000));
  }

  async seed(): Promise<void> {
    await seedHistoryFixtures(this.prisma, this.prefix);
    await this.prisma.member.update({ where: { id: this.names.officerId }, data: { canLogin: true, accessRoles: { create: { role: "ADMIN" } } } });
    await this.person(this.requesterId(), "ADMIN");
  }

  private async person(id: string, role: "ADMIN" | "USER"): Promise<void> {
    await this.prisma.member.create({ data: { id, email: `${id}@example.invalid`, passwordHash: "not-a-real-password", firstName: "Credit", lastName: id, ageTier: "ADULT", role } });
  }

  async member(tag: string): Promise<string> {
    const id = `${this.prefix}m-${tag}`;
    await this.person(id, "USER");
    this.members.push(id);
    return id;
  }

  private async journal() {
    const { resolveBookingMoneyPostingContext } = await import("@/lib/member-money/doors");
    return resolveBookingMoneyPostingContext();
  }

  /** What the Xero worker would have done by now: no note is still being raised for any of this credit. */
  private async notesRaised(): Promise<void> {
    await this.prisma.xeroSyncOperation.deleteMany({ where: { localModel: "MemberCredit", localId: { in: (await this.prisma.memberCredit.findMany({ where: { memberId: { startsWith: this.prefix } }, select: { id: true } })).map((row) => row.id) } } });
  }

  private async review(memberId: string, amountCents: number, grantAccount: "GOODWILL" | null, description: string): Promise<{ requestId: string; creditId: string }> {
    const credit = await import("@/lib/member-credit");
    this.tick();
    const requestId = `${this.prefix}request-${(this.sequence += 1)}`;
    await this.prisma.adminCreditAdjustmentRequest.create({ data: { id: requestId, memberId, amountCents, description, grantAccount, idempotencyKey: requestId, requestedById: this.requesterId() } });
    this.tick();
    const approved = await credit.reviewAdminAdjustmentRequest(memberId, requestId, "APPROVE", this.names.officerId);
    await this.notesRaised();
    return { requestId, creditId: approved.credit!.id };
  }

  grant = async (memberId: string, cents: number, description = "Goodwill") => (await this.review(memberId, cents, "GOODWILL", description)).creditId;
  deduct = (memberId: string, cents: number, description = "Put right") => this.review(memberId, -cents, null, description);

  async cancelDeduction(memberId: string, requestId: string): Promise<void> {
    const correction = await this.prisma.adminCreditDeductionCorrection.findUnique({ where: { requestId } })
      ?? await this.prisma.adminCreditDeductionCorrection.create({ data: { requestId, memberId } });
    await this.prisma.xeroSyncOperation.deleteMany({ where: { localId: correction.id } });
    await this.prisma.xeroSyncOperation.create({ data: { direction: "OUTBOUND", entityType: "CREDIT_NOTE", operationType: "UPDATE", localModel: "AdminCreditDeductionCorrection", localId: correction.id, status: "FAILED",
      queueType: "ADMIN_CREDIT_DEDUCTION_CORRECTION", idempotencyKey: `${this.prefix}${correction.id}` } });
    this.tick();
    const { cancelAdminCreditDeductionCorrection } = await import("@/lib/admin-credit-deduction-cancel");
    await cancelAdminCreditDeductionCorrection({ memberId, correctionId: correction.id, adminId: this.names.officerId });
  }

  async opening(memberId: string, cents: number): Promise<{ batchId: string; creditId: string }> {
    const credit = await import("@/lib/member-credit");
    this.tick();
    const batch = await this.prisma.openingCreditBatch.create({ data: { batchKey: `${this.prefix}batch-${(this.sequence += 1)}`, totalCents: cents, rowCount: 1, negativeCreditCountAtPost: 0, postedById: this.names.officerId } });
    const journal = await this.journal();
    await this.prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(memberId, tx);
      await credit.postOpeningCreditRows(tx, { batchId: batch.id, approvedById: this.names.officerId, journal, credits: [{ memberId, amountCents: cents, description: "Opening balance" }] });
    });
    return { batchId: batch.id, creditId: (await this.prisma.memberCredit.findFirstOrThrow({ where: { openingCreditBatchId: batch.id } })).id };
  }

  async reverseOpening(memberId: string, { batchId, creditId }: { batchId: string; creditId: string }, cents: number): Promise<void> {
    const credit = await import("@/lib/member-credit");
    this.tick();
    const journal = await this.journal();
    await this.prisma.$transaction(async (tx) => {
      await credit.lockMemberCreditLedger(memberId, tx);
      await tx.openingCreditBatch.update({ where: { id: batchId }, data: { reversedAt: new Date() } });
      await credit.reverseOpeningCreditRows(tx, { batchId, approvedById: this.names.officerId, format: CLUB_FORMAT_TEST, journal, credits: [{ id: creditId, memberId, amountCents: cents }] });
    });
  }

  /** A $200.00 booking (two guests, two nights), `creditCents` of it paid with account credit and the rest by card, or asked for by bank transfer and not paid. */
  async book(memberId: string, name: string, creditCents: number, options: { settle?: false } = {}): Promise<string> {
    const id = `${this.prefix}${name}`;
    this.bookings.push(id);
    this.tick();
    const cardCents = 20_000 - creditCents;
    await createHistoryBooking(this.prisma, { ...this.names, memberId }, id, { payment: options.settle === false ? { amountCents: cardCents, source: "INTERNET_BANKING" } : { amountCents: cardCents, source: "STRIPE", intent: `pi_${id}` } });
    await this.prisma.booking.update({ where: { id }, data: { createdAt: new Date() } });
    if (options.settle === false) {
      const { recordInternetBankingPaymentTransaction } = await import("@/lib/payment-transactions");
      await recordInternetBankingPaymentTransaction({ paymentId: `${id}-payment`, amountCents: cardCents, status: "PENDING", reference: `REF-${id}`, reason: "internet_banking_booking_payment", store: this.prisma });
    }
    if (creditCents > 0) await this.spend(memberId, id, creditCents);
    if (options.settle !== false) await settleHistoryByCard(id, cardCents);
    return id;
  }

  async spend(memberId: string, bookingId: string, cents: number): Promise<void> {
    const credit = await import("@/lib/member-credit");
    this.tick();
    const journal = await this.journal();
    // Both in one transaction, as a booking writes them: a trial run reading between the two would find the payment and the credit rows apart.
    await this.prisma.$transaction(async (tx) => {
      await tx.payment.update({ where: { bookingId }, data: { creditAppliedCents: { increment: cents } } });
      await credit.applyCreditToBooking(memberId, cents, bookingId, tx, CLUB_FORMAT_TEST, { journal });
    });
  }

  async cancel(bookingId: string, refundMethod: "card" | "credit" = "credit"): Promise<void> {
    this.tick();
    const { cancelBooking } = await import("@/lib/booking-cancel");
    expect((await cancelBooking(bookingId, this.names.officerId, "ADMIN", "127.0.0.1", CLUB_FORMAT_TEST, refundMethod)).status).toBe(200);
    await this.notesRaised();
  }

  /** The second guest taken off by the real removal door, half the reduction given as account credit. */
  async removeGuest(bookingId: string): Promise<void> {
    this.tick();
    const { removeBookingGuestInTransaction } = await import("@/lib/booking-guest-removal-service");
    const journal = await this.journal();
    await this.prisma.$transaction((tx) => removeBookingGuestInTransaction({ tx, bookingId, guestId: `${bookingId}-g2`, actorMemberId: this.names.officerId, actorRole: "ADMIN", settlementMethod: "credit",
      today: new Date("2026-07-01T00:00:00.000Z"), format: CLUB_FORMAT_TEST, journal, yearEndMonth: 3 }), { timeout: 30_000 });
    await this.notesRaised();
  }

  async giveBack(memberId: string, bookingId: string, cents: number): Promise<void> {
    const credit = await import("@/lib/member-credit");
    this.tick();
    const journal = await this.journal();
    await this.prisma.$transaction(async (tx) => {
      await credit.giveBackAppliedCredit({ memberId, bookingId, giveBackCentsOf: () => cents, description: "Applied credit returned", format: CLUB_FORMAT_TEST, journal }, tx);
      await tx.payment.update({ where: { bookingId }, data: { creditAppliedCents: { decrement: cents } } });
    });
  }

  /** The credit drawn onto the booking was spent in Xero on something else first: the app lets the booking's part go and writes the credit down. */
  async converge(creditId: string, noteId: string, bookingId: string, totalCents: number, cents: number): Promise<void> {
    this.tick();
    await this.prisma.memberCredit.update({ where: { id: creditId }, data: { xeroCreditNoteId: noteId } });
    await this.prisma.memberCreditNoteAllocation.create({ data: { memberCreditId: creditId, xeroCreditNoteId: noteId, appliedToBookingId: bookingId, amountCents: cents } });
    const { convergeCreditNoteSpentOutsideApp } = await import("@/lib/xero-applied-credit-spent-outside-app");
    expect(await convergeCreditNoteSpentOutsideApp({ bookingId, creditNoteId: noteId, requestedCents: cents, xeroAllocations: [{ invoiceId: `${this.prefix}outside-invoice`, cents }], xeroPayments: [],
      noteTotalCents: totalCents, remainingCents: totalCents - cents })).toMatchObject({ converged: true, writtenDownCents: cents });
  }

  /** The credit's Xero note as Xero shows it with `spentCents` of it used on something the app does not know. */
  async outsideSpend(creditId: string, noteId: string, totalCents: number, spentCents: number): Promise<void> {
    this.tick();
    await this.prisma.memberCredit.update({ where: { id: creditId }, data: { xeroCreditNoteId: noteId } });
    const { mirrorCreditNoteOutsideSpend } = await import("@/lib/xero-credit-note-mirror");
    expect(await mirrorCreditNoteOutsideSpend({ creditNoteId: noteId, status: spentCents === totalCents ? "PAID" : "AUTHORISED", totalCents, remainingCents: totalCents - spentCents,
      allocations: spentCents > 0 ? [{ invoiceId: `${this.prefix}outside-invoice`, cents: spentCents }] : [], payments: [], updatedAt: new Date(Date.now() - 600_000) }, { now: new Date() })).toMatchObject({ acted: true });
  }

  async merge(keeperId: string, loserId: string): Promise<void> {
    this.tick();
    const merging = await import("@/lib/member-merge");
    const preview = await merging.buildMemberMergePreview({ masterId: keeperId, loserId, actorMemberId: this.names.officerId });
    expect(preview.blockers).toEqual([]);
    await merging.executeMemberMerge({ masterId: keeperId, loserId, actorMemberId: this.names.officerId, previewToken: preview.previewToken, confirmationText: preview.confirmationPhrase });
    this.members.splice(this.members.indexOf(loserId), 1);
  }

  /** The history as it stood before either ledger: no journal and no old ledger lines. */
  async strip(memberIds: readonly string[], bookingIds: readonly string[]): Promise<void> {
    await releaseMemberJournalsForTeardown(this.prisma, memberIds);
    for (const id of bookingIds) await stripAllLines(this.prisma, id);
  }

  projection = (memberIds: readonly string[], bookingIds: readonly string[]) => this.prisma.$transaction((tx) => creditProjection(tx, memberIds, bookingIds));

  /** Post a member's subject as the trial does, look inside before each try is rolled back, and leave nothing. `inside` reads the last try's journal. */
  async look(seed: CreditSeed, inside?: (tx: Prisma.TransactionClient) => Promise<void>): Promise<{ outcomes: TrialOutcome[]; journal: Awaited<ReturnType<typeof creditProjection>>; tries: number }> {
    // Loaded here, as every live module is: a suite that skips without a database must not open one by importing this.
    const { noFindings, postCreditSubject } = await import("@/lib/member-money-back-post-credit");
    const context = await trialContext();
    const findings = noFindings();
    for (let tries = 1; ; tries += 1) {
      const seen: { outcomes?: TrialOutcome[]; journal?: Awaited<ReturnType<typeof creditProjection>> } = {};
      await this.prisma.$transaction(async (tx) => {
        const tried = await postCreditSubject(tx, seed, findings, context);
        if (tried.kind === "JUDGED") {
          seen.outcomes = tried.outcomes;
          seen.journal = await creditProjection(tx, findings.subject!.memberIds, findings.subject!.bookingIds);
          await inside?.(tx);
        }
        throw new Error(ROLLED_BACK);
      }, { timeout: 60_000, maxWait: 20_000 }).catch((error: Error) => { if (error.message !== ROLLED_BACK) throw error; });
      if (seen.outcomes) return { outcomes: seen.outcomes, journal: seen.journal!, tries };
      if (tries > 20) throw new Error("the subject never settled");
    }
  }

  async clean(): Promise<void> {
    const { prisma, prefix } = this;
    const people = { startsWith: prefix };
    await releaseMemberJournalsForTeardown(prisma, (await prisma.member.findMany({ where: { id: people }, select: { id: true } })).map((row) => row.id));
    await this.notesRaised();
    const corrections = (await prisma.adminCreditDeductionCorrection.findMany({ where: { memberId: people }, select: { id: true } })).map((row) => row.id);
    await prisma.xeroSyncOperation.deleteMany({ where: { localId: { in: corrections } } });
    await prisma.adminCreditDeductionCorrectionLine.deleteMany({ where: { correctionId: { in: corrections } } });
    await prisma.adminCreditDeductionCorrection.deleteMany({ where: { id: { in: corrections } } });
    await prisma.memberCreditNoteAllocation.deleteMany({ where: { appliedToBookingId: people } });
    await prisma.memberCredit.deleteMany({ where: { memberId: people } });
    await prisma.adminCreditAdjustmentRequest.deleteMany({ where: { memberId: people } });
    await prisma.openingCreditBatch.deleteMany({ where: { batchKey: people } });
    await prisma.auditLog.deleteMany({ where: { OR: [{ memberId: people }, { actorMemberId: people }, { subjectMemberId: people }, { targetId: people }] } });
    await prisma.memberAccessRole.deleteMany({ where: { memberId: people } });
    await cleanHistories(prisma, prefix);
    await prisma.member.deleteMany({ where: { id: people } });
  }
}
