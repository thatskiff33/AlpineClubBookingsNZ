import "server-only";

/**
 * ONE JOINING FEE FROM BEFORE THE LEDGER, POSTED AND JUDGED (#4521, Ledger M9 part
 * 4; lane decision, 1 Jan 2027: old joining fees go in with their payments, so
 * nobody shows as owing a fee they have paid). A step of the member-money trial
 * run, which always rolls it back (`member-money-back-post-subscriptions.ts`).
 *
 * WHICH FEES. A member with a live joining fee invoice linked, no fee row and no R19:
 * an earlier release invoiced the fee and kept nothing else. The fee is the amount
 * the link recorded when the invoice was made, never the fee schedule's amount now,
 * on the day the invoice was sent. A link with no amount is listed. So is one
 * invoice linked to two members, for both, and a link that was turned off
 * or that no fee on record names (`readFeesNotAccountedFor`).
 *
 * HOW. Through the live doors only: `recordPastJoiningFee` makes the row and R19,
 * then `recordJoiningFeeInvoiceIn`, the body a live read of the invoice runs,
 * records its payments (R07) or its void. A paid fee refunded by a credit note in
 * Xero posts nothing for the refund, as it does live. One whose invoice Xero shows
 * credited is listed.
 *
 * LOCKS (`INV-LOCK-001` to `003`). The member's lifecycle key, as the officer's
 * later charge takes it, then the fee's row inside the doors. No `lock(1)`: no
 * revenue is taken back. No provider is asked: the invoice comes from the file
 * read earlier on the live site (`old-membership-invoice-read.ts`).
 */
import type { Prisma, PrismaClient } from "@prisma/client";

import { recordPastJoiningFee } from "@/lib/joining-fee-charge";
import { feeInvoiceWasMadeFor, isVoidedLink, recordJoiningFeeInvoiceIn } from "@/lib/joining-fee-invoice";
import { memberInvoiceLinkWhere } from "@/lib/joining-fee-links";
import { acquireMemberLifecycleLocks } from "@/lib/member-lifecycle-lock";
import { readJoiningFeePosition, readPostedJoiningFees, readSubscriptionCensus, type ChargePosition, type MemberMoneyPostingContext } from "@/lib/member-money";
import { runDeferredJournalChecks } from "@/lib/member-money/doors";
import type { JoiningFeeOutcome, MembershipMoney, MembershipNote } from "@/lib/member-money-back-post-subscriptions-report";
import { provenOldInvoice, type OldInvoiceFile } from "@/lib/old-membership-invoice-read";
import { isVoidedXeroInvoice } from "@/lib/subscription-xero-receipts";
import { asRecord } from "@/lib/xero-json";

type Tx = Prisma.TransactionClient;
type Db = Tx | PrismaClient;

/** What every bill and fee of a run is posted with. Resolved before any transaction opens (`INV-LOCK-004`). */
export interface MembershipTrialContext {
  /** Active: the run refuses to start otherwise. */
  journal: MemberMoneyPostingContext;
  currency: string;
  /** The invoices read on the live site; null with no `--read-xero` file. */
  invoices: OldInvoiceFile | null;
  money: (cents: number) => string;
}

/** What positions in the journal come to together. */
export function moneyOf(positions: readonly ChargePosition[]): MembershipMoney {
  const sum = (centsOf: (position: ChargePosition) => number) => positions.reduce((total, position) => total + centsOf(position), 0);
  const [billedCents, liveCents, receivedCents, appliedCents] = [sum((one) => one.billedCents ?? 0), sum((one) => one.liveCents), sum((one) => one.receivedCents), sum((one) => one.appliedCents)];
  return { billedCents, receivedCents, takenOffCents: billedCents - liveCents, owingCents: liveCents - appliedCents, heldCents: receivedCents - appliedCents };
}

/** The census of exactly these bills and fees, with nothing excused for its age: a fault is the whole subject's. */
export async function judgeMembership(tx: Tx, only: { chargeIds: readonly string[]; feeIds: readonly string[] }, money: (cents: number) => string): Promise<{ faults: string | null; notes: MembershipNote[] }> {
  await runDeferredJournalChecks(tx);
  const census = await readSubscriptionCensus(tx, { since: new Date(0), only });
  return {
    faults: census.faults.length === 0 ? null : `the journal would not pass the subscription census: ${census.faults.map((fault) => `${fault.kind} ${money(fault.cents)} (${fault.chargeId})`).join("; ")}`,
    notes: census.information.map(({ kind, cents }) => ({ kind, cents })),
  };
}

export interface OldJoiningFee {
  memberId: string;
  invoice: { id: string; number: string | null; url: string | null; metadata: Prisma.JsonObject };
  /** What the link recorded the invoice was raised for; null where it recorded none. */
  feeCents: number | null;
  linkedAt: Date;
  /** The other members the same invoice is linked to. It is one member's fee, and nothing here says whose. */
  alsoLinkedTo: string[];
}

const FEE_LINK = { localId: true, xeroObjectId: true, xeroObjectNumber: true, xeroObjectUrl: true, metadata: true, createdAt: true } as const satisfies Prisma.XeroObjectLinkSelect;
const LINK_ORDER = [{ localId: "asc" }, { xeroObjectId: "asc" }] as const satisfies Prisma.XeroObjectLinkOrderByWithRelationInput[];
/** Every member's joining fee link, or these members'. */
const feeLinksOf = (memberIds: readonly string[] | null) => ({ ...memberInvoiceLinkWhere({ in: [] }), localId: memberIds ? { in: [...memberIds] } : undefined });
const feeCentsOf = (metadata: Prisma.JsonValue) => {
  const cents = asRecord(metadata)?.feeAmountCents;
  return typeof cents === "number" && Number.isInteger(cents) && cents > 0 ? cents : null;
};

/**
 * The joining fees from before the ledger, by member: a live invoice linked, and
 * neither a fee row nor R19. A member has at most one such link
 * (`XeroObjectLink_entrance_fee_active_unique`). `memberIds`: only theirs.
 */
export async function readOldJoiningFees(db: Db, memberIds: readonly string[] | null): Promise<OldJoiningFee[]> {
  const links = (await db.xeroObjectLink.findMany({ where: feeLinksOf(memberIds), orderBy: LINK_ORDER, select: FEE_LINK })).filter((link) => !isVoidedLink(link));
  // Asked of every member, whoever the run is for.
  const sharing = (await db.xeroObjectLink.findMany({ where: { ...feeLinksOf(null), xeroObjectId: { in: links.map((link) => link.xeroObjectId) } }, orderBy: LINK_ORDER, select: { localId: true, xeroObjectId: true, metadata: true } }))
    .filter((link) => !isVoidedLink(link));
  const members = [...new Set(links.map((link) => link.localId))];
  const charged = new Set([
    ...(await db.memberJoiningFeeCharge.findMany({ where: { memberId: { in: members } }, select: { memberId: true } })).map((row) => row.memberId),
    ...(await readPostedJoiningFees(db, members)).map((fee) => fee.feeId),
  ]);
  return links.filter((link) => !charged.has(link.localId)).map((link) => ({
    memberId: link.localId, linkedAt: link.createdAt, feeCents: feeCentsOf(link.metadata),
    invoice: { id: link.xeroObjectId, number: link.xeroObjectNumber, url: link.xeroObjectUrl, metadata: (asRecord(link.metadata) ?? {}) as Prisma.JsonObject },
    alsoLinkedTo: sharing.filter((one) => one.xeroObjectId === link.xeroObjectId && one.localId !== link.localId).map((one) => one.localId),
  }));
}

/**
 * NONE IN SILENCE: every joining fee link the run has not already said, on or off.
 * `said`: the invoices of the fees it tried. Of the rest, one recorded as voided has no
 * money on it, one a fee's row names, or that was made for a fee already in the journal
 * (the app joins the two when it next meets the fee), is that fee's, and one that is off while
 * another link to its invoice is on is that link's. Anything else is listed, never
 * posted, because no record says which fee it was:
 *
 * - off: a merge turned off the second member's, or a deletion the member's own. Ann and
 *   Sam were one person with two records and paid $75.00 on each.
 * - on, beside a fee that does not name it: a merge moved Sam's old paid $75.00 to Ann,
 *   whose own fee was charged by the app.
 *
 * `memberIds` are the members the links name, and a merged one's is its old id, so a run
 * over named members does not show that one; the whole run does.
 */
export async function readFeesNotAccountedFor(db: Db, memberIds: readonly string[] | null, said: ReadonlySet<string>): Promise<Extract<JoiningFeeOutcome, { kind: "FEE_LEFT_OUT" }>[]> {
  const rest = (await db.xeroObjectLink.findMany({ where: { ...feeLinksOf(memberIds), active: undefined }, orderBy: LINK_ORDER, select: { ...FEE_LINK, active: true } })).filter((link) => !said.has(link.xeroObjectId));
  const invoiceIds = [...new Set(rest.map((link) => link.xeroObjectId))];
  const links = await db.xeroObjectLink.findMany({ where: { xeroObjectType: "INVOICE", xeroObjectId: { in: invoiceIds } }, select: { xeroObjectId: true, active: true, metadata: true } });
  const fees = await db.memberJoiningFeeCharge.findMany({ where: { xeroInvoiceId: { in: invoiceIds } }, select: { xeroInvoiceId: true } });
  const settled = new Set([...links.filter(isVoidedLink).map((link) => link.xeroObjectId), ...fees.map((fee) => fee.xeroInvoiceId)]);
  const on = new Set(links.filter((link) => link.active).map((link) => link.xeroObjectId));
  const left = rest.filter((link) => !settled.has(link.xeroObjectId) && (link.active || !on.has(link.xeroObjectId)));
  const itsOwn = new Set<string>();
  for (const link of left) {
    const held = [...await db.memberJoiningFeeCharge.findMany({ where: { memberId: link.localId }, select: { id: true } }), ...(await readPostedJoiningFees(db, [link.localId])).map((fee) => ({ id: fee.feeId }))];
    if (held.length > 0 && await feeInvoiceWasMadeFor(db, held.map((fee) => fee.id), link.xeroObjectId)) itsOwn.add(link.xeroObjectId);
  }
  return left.filter((link) => !itsOwn.has(link.xeroObjectId)).map((link) => ({
    kind: "FEE_LEFT_OUT", memberId: link.localId, invoiceId: link.xeroObjectId, feeCents: feeCentsOf(link.metadata),
    ...(link.active
      ? { reason: "NO_FEE_NAMES_IT" as const, detail: `its invoice ${link.xeroObjectId} is linked to the member, and the joining fee on record for them does not name it` }
      : { reason: "LINK_TURNED_OFF" as const, detail: `the link to its invoice ${link.xeroObjectId} was turned off, as a member merge or a deletion does, and no joining fee on record names that invoice` }),
  }));
}

/** The day the fee's invoice was sent: its own operation's, else the day the link was made. */
async function chargedOn(tx: Tx, fee: OldJoiningFee): Promise<Date> {
  const sent = await tx.xeroSyncOperation.findFirst({
    where: { localModel: "Member", localId: fee.memberId, xeroObjectType: "INVOICE", xeroObjectId: fee.invoice.id }, orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: { createdAt: true },
  });
  return sent?.createdAt ?? fee.linkedAt;
}

/**
 * One member's old joining fee, posted and judged in the caller's transaction,
 * which it rolls back. Null where the member has no such fee once their key is
 * held: it was charged since the run listed it.
 */
export async function postJoiningFeeHistory(tx: Tx, memberId: string, context: MembershipTrialContext): Promise<JoiningFeeOutcome | null> {
  await acquireMemberLifecycleLocks(tx, [memberId]);
  // Read again under the key: the run listed it before.
  const [fee] = await readOldJoiningFees(tx, [memberId]);
  if (!fee) return null;
  const leftOut = (reason: Extract<JoiningFeeOutcome, { kind: "FEE_LEFT_OUT" }>["reason"], detail: string): JoiningFeeOutcome => ({ kind: "FEE_LEFT_OUT", memberId, invoiceId: fee.invoice.id, reason, detail, feeCents: fee.feeCents });
  if (fee.alsoLinkedTo.length > 0) return leftOut("INVOICE_LINKED_TWICE", `its invoice ${fee.invoice.id} is also linked to member ${fee.alsoLinkedTo.join(", ")}, and it is one member's fee`);
  if (fee.feeCents === null) return leftOut("NO_STORED_AMOUNT", `the link to its invoice ${fee.invoice.id} does not say what the fee was, and no fee is priced again`);
  // The app never credits a joining fee's invoice. A credit on one settled it some way no record here explains, so it is listed
  // rather than shown as still owed. A paid fee refunded by credit note is not that: the note is paid out, and the invoice stays paid.
  const proven = provenOldInvoice(context.invoices, fee.invoice.id, { cents: fee.feeCents, currency: context.currency, recordedCreditCents: 0 }, context.money);
  if ("reason" in proven) return leftOut(proven.reason, proven.detail);
  if (!await recordPastJoiningFee(tx, context.journal, { memberId, chargedCents: fee.feeCents, chargedAt: await chargedOn(tx, fee), invoice: fee.invoice })) return null;
  await recordJoiningFeeInvoiceIn(tx, context.journal, memberId, { tenantId: context.invoices!.tenantId, invoice: proven.invoice });
  const judged = await judgeMembership(tx, { chargeIds: [], feeIds: [memberId] }, context.money);
  if (judged.faults) return leftOut("JOURNAL_WOULD_NOT_PASS", judged.faults);
  return { kind: "FEE_READY", memberId, invoiceId: fee.invoice.id, money: moneyOf([await readJoiningFeePosition(tx, memberId)]),
    notes: [...judged.notes, ...(isVoidedXeroInvoice(proven.invoice) ? [{ kind: "VOID_NOT_RECORDED" as const, cents: fee.feeCents }] : [])] };
}
