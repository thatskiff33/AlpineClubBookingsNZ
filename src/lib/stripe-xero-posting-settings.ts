/**
 * THE STRIPE FEE AND PAYOUT POSTER'S SETTINGS (#4997 PR 2b; `INV-INT-053`):
 * the only writer of `StripeXeroPostingSettings`, the preview a start date is
 * saved against, what the settings card shows, and the health line.
 *
 * The start date is the switch. A new or changed start date is saved only when
 * posting is released (`stripe-xero-posting-release.ts`), everything the poster
 * needs is in place in the app and in Xero, and the treasurer has ticked a
 * preview that still says what would post: its digest is recomputed here and a
 * different answer refuses the save. Clearing the date, or changing the contact
 * while posting is off, needs none of that.
 *
 * The preview counts the facts the enqueue pass would claim, through the same
 * reader (`readEligibleStripeXeroFacts`) and the same two date rules
 * (`planStripeFeeDocument`, `planStripePayoutSend`); it restates neither
 * (`INV-SSOT`).
 *
 * Lock-free (`INV-LOCK-001`): one serializable read-then-write of the one row
 * and its audit row, no advisory key. Every Xero read is made before the
 * transaction (`INV-LOCK-004`). A save that switches posting off while a pass
 * runs is read by the handler before each send, as PR 2a built it.
 */
import { createHash } from "node:crypto";
import type { Prisma, PrismaClient } from "@prisma/client";
import { adminMenuPath } from "@/lib/admin-menu-path";
import { buildStructuredAuditLogCreateArgs, getAuditRequestContext } from "@/lib/audit";
import { clubToday, dateOnlyInstantOf, requireCalendarDate, type CalendarDate } from "@/lib/club-time";
import { readClubTimeZoneOutsideRequest } from "@/lib/club-time-zone-runtime";
import { prisma } from "@/lib/prisma";
import { STRIPE_EVIDENCE_SWEPT_RUN_WHERE } from "@/lib/stripe-balance-evidence-sync";
import type { StripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment";
import { readStripeFeeTaxTreatment } from "@/lib/stripe-fee-tax-treatment-settings";
import { readEligibleStripeXeroFacts, readStripeXeroPostingPrerequisites, stripeDateOf, unsetStripeXeroPrerequisites } from "@/lib/stripe-xero-posting-eligibility";
import { isStripeXeroHeldForLock, STRIPE_XERO_QUEUE_TYPES, XERO_OUTBOX_STRIPE_FEE_TYPE, XERO_OUTBOX_STRIPE_PAYOUT_TYPE } from "@/lib/stripe-xero-posting-payload";
import { planStripeFeeDocument, planStripePayoutSend } from "@/lib/stripe-xero-posting-plan";
import { STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE, stripeXeroPostingReleased } from "@/lib/stripe-xero-posting-release";
import { readChartForMappingSave } from "@/lib/xero-account-mapping-save";
import { changedCodeRefusals } from "@/lib/xero-account-mapping-write-checks";
import { callXeroApi, getAuthenticatedXeroClient } from "@/lib/xero-api-client";
import { XERO_BANK_TRANSACTIONS_OAUTH_SCOPE } from "@/lib/xero-config";
import { isActiveXeroContactStatus } from "@/lib/xero-contact-status";
import { getXeroErrorStatusCode } from "@/lib/xero-error-shape";
import { readXeroScopeGrant, xeroReconnectForScopesMessage, type XeroScopeGrant } from "@/lib/xero-granted-scopes";
import { readStoredStripeXeroPostingSettings as readStoredSettings, readStripeXeroLock, readStripeXeroPostingSwitch, STRIPE_XERO_POSTING_SETTINGS_ID, type StripeXeroLockRead } from "@/lib/xero-stripe-provider-postings";
import { readXeroTaxHealth } from "@/lib/xero-tax-health";

const WORKFLOW = "stripeXeroPostingSettings";

/** The most facts one preview reads. Past it the counts are a floor, and the preview says so. */
export const STRIPE_XERO_PREVIEW_LIMIT = 2000;
/** The most rows either list shows; its count still covers every row read. */
const PREVIEW_LIST_LIMIT = 100;

type StoredSettings = Awaited<ReturnType<typeof readStoredSettings>>;

// ---------------------------------------------------------------------------
// What Xero says: the contact and the lock date
// ---------------------------------------------------------------------------

/** The chosen Stripe supplier contact as Xero has it now. `unreadable` claims nothing either way. */
export interface StripeXeroContactView {
  id: string;
  name: string | null;
  state: "active" | "inactive" | "missing" | "unreadable";
}

async function readStripeContact(contactId: string): Promise<StripeXeroContactView> {
  try {
    const { xero, tenantId } = await getAuthenticatedXeroClient();
    const response = await callXeroApi(() => xero.accountingApi.getContact(tenantId, contactId), {
      operation: "getContact", resourceType: "CONTACT", workflow: WORKFLOW, context: `getContact(${contactId})`,
    });
    const contact = response.body.contacts?.[0];
    // Only the contact asked for counts: an answer about any other is not this one's name or standing.
    if (contact?.contactID?.toLowerCase() !== contactId.toLowerCase()) return { id: contactId, name: null, state: "missing" };
    const status = contact.contactStatus === undefined ? null : String(contact.contactStatus);
    return { id: contactId, name: contact.name ?? null, state: isActiveXeroContactStatus(status) ? "active" : "inactive" };
  } catch (error) {
    return { id: contactId, name: null, state: getXeroErrorStatusCode(error) === 404 ? "missing" : "unreadable" };
  }
}

/** One reason a save is refused. `retry` marks one that nothing but trying again answers. */
interface Blocker {
  text: string;
  retry: boolean;
}

function contactBlocker(contact: StripeXeroContactView): Blocker | null {
  if (contact.state === "active") return null;
  if (contact.state === "unreadable") return { text: "The Stripe supplier contact could not be read from Xero. Try again.", retry: true };
  if (contact.state === "missing") return { text: "The Stripe supplier contact chosen is not in the connected Xero organisation. Choose another.", retry: false };
  return { text: `The Stripe supplier contact ${contact.name ? `"${contact.name}"` : "chosen"} is not active in Xero. Choose an active contact.`, retry: false };
}

/** The latest finished sweep of Stripe's balance records: the fees and payouts are read from what it stored. */
function readLastEvidenceSweep() {
  return prisma.cronJobRun.findFirst({ where: STRIPE_EVIDENCE_SWEPT_RUN_WHERE, orderBy: { startedAt: "desc" }, select: { startedAt: true } });
}

// ---------------------------------------------------------------------------
// The preview
// ---------------------------------------------------------------------------

export interface StripeXeroPreviewGroup {
  count: number;
  /** Fees net: what Stripe kept, less what it gave back. */
  totalCents: number;
  earliest: string | null;
  latest: string | null;
}

export interface StripeXeroPostingPreview {
  postFrom: string;
  stripeContactId: string | null;
  fees: StripeXeroPreviewGroup;
  payouts: StripeXeroPreviewGroup;
  payoutReturns: StripeXeroPreviewGroup;
  lock: StripeXeroLockRead;
  /** The fee GST treatment the fees would post under: a change of it after the preview is a different preview. */
  feeTaxTreatment: StripeFeeTaxTreatment;
  /** Fees dated on or before the lock, which post on the first open day after it. */
  redatedFees: Array<{ stripeId: string; stripeDate: string; amountCents: number; documentDate: string }>;
  redatedFeeCount: number;
  /** Payouts and returns dated on or before the lock, which wait for the treasurer. */
  heldTransfers: Array<{ stripeId: string; stripeDate: string; amountCents: number; kind: "payout" | "payout return" }>;
  heldTransferCount: number;
  /** More than `STRIPE_XERO_PREVIEW_LIMIT` facts are eligible, so every count here is a floor. */
  truncated: boolean;
  /** Why a save of this start date would be refused now; empty when it would not be. */
  blockers: string[];
  /** What a save must send back: it changes when the date, contact, counts, totals, lock day or fee GST treatment do. */
  digest: string;
}

function emptyGroup(): StripeXeroPreviewGroup {
  return { count: 0, totalCents: 0, earliest: null, latest: null };
}

function addToGroup(group: StripeXeroPreviewGroup, fact: { amountCents: number; stripeDate: string }): void {
  group.count += 1;
  group.totalCents += fact.amountCents;
  if (group.earliest === null || fact.stripeDate < group.earliest) group.earliest = fact.stripeDate;
  if (group.latest === null || fact.stripeDate > group.latest) group.latest = fact.stripeDate;
}

/**
 * Everything a start date needs beyond the release, the tick and the preview:
 * the connection and its scope, the poster's prerequisites, each mapped account
 * still in the chart as the right kind, the contact active, Xero agreeing with
 * the club's tax treatment, the evidence the fees are read from reaching back
 * to the date, and a lock date that could be read. Xero is asked nothing while
 * it is not connected: that one reason says it.
 */
async function readStartBlockers(input: { postFrom: CalendarDate; stripeContactId: string | null; grant: XeroScopeGrant; lock: StripeXeroLockRead }): Promise<Blocker[]> {
  const blockers: Blocker[] = [];
  const refuse = (text: string) => blockers.push({ text, retry: false });
  const retry = (text: string) => blockers.push({ text, retry: true });
  const { grant } = input;
  const connected = grant.state !== "not-connected";

  if (grant.state === "not-connected") refuse(`Xero is not connected. Connect it under ${adminMenuPath("xero-setup")} first.`);
  else if (grant.state === "missing") refuse(xeroReconnectForScopesMessage(grant.missing) ?? "Reconnect Xero.");
  else if (grant.state === "unknown") refuse("The Xero connection's permissions could not be read, so the app cannot tell whether it may post bank transactions. Reconnect Xero, then try again.");

  const prerequisites = await readStripeXeroPostingPrerequisites(input.stripeContactId, input.postFrom);
  const unset = unsetStripeXeroPrerequisites(prerequisites);
  if (unset.length > 0) refuse(`Set these first: ${unset.join("; ")}.`);

  if (connected) {
    const mapped = prerequisites.flatMap((item) => (item.account?.code ? [{ key: item.account.key, code: item.account.code }] : []));
    const [chart, contact, tax] = await Promise.all([
      readChartForMappingSave(),
      input.stripeContactId ? readStripeContact(input.stripeContactId) : null,
      readXeroTaxHealth().catch(() => null),
    ]);
    if (chart.kind === "unavailable") retry("Xero's chart of accounts could not be read, so the mapped accounts could not be confirmed. Try again.");
    else if (chart.kind === "chart") for (const refusal of changedCodeRefusals(mapped, chart.accounts)) refuse(refusal.message);
    const contactRefusal = contact ? contactBlocker(contact) : null;
    if (contactRefusal) blockers.push(contactRefusal);
    if (!tax?.checked) retry("Xero's tax settings could not be checked. Try again.");
    else for (const problem of tax.problems) refuse(problem);
  }

  // Fees are read from the stored balance records, so a start before the oldest of them would silently post less
  // than the treasurer was shown the date for. The first sweep reaches back days, not to any date asked for.
  // The oldest record's own day is allowed though a sweep may hold only its later hours (the guide says to check):
  // refusing it would bar a club's first Stripe day, which no earlier record can ever vouch for.
  const [sweep, oldest, zone] = await Promise.all([
    readLastEvidenceSweep(),
    prisma.stripeBalanceTransactionEvidence.aggregate({ _min: { stripeCreatedAt: true } }),
    readClubTimeZoneOutsideRequest(),
  ]);
  if (!sweep) {
    refuse("No sweep of Stripe's balance records has finished yet, so the app does not hold the fees and payouts to post. It runs with the payments cron; try again after its next run.");
  } else if (oldest._min.stripeCreatedAt) {
    const oldestDay = stripeDateOf(oldest._min.stripeCreatedAt, zone);
    if (input.postFrom < oldestDay) refuse(`The start date is before the oldest Stripe record the app holds (${oldestDay}). Choose ${oldestDay} or later.`);
  } else {
    const today = clubToday(zone);
    if (input.postFrom < today) refuse(`The app holds no Stripe records yet, so the start date cannot be before today (${today}).`);
  }

  if (connected && input.lock.state === "unreadable") {
    retry("Xero's lock date could not be read, so the app cannot say which fees would be re-dated or which payouts held. Try again.");
  }
  return blockers;
}

async function buildPreview(input: { postFrom: CalendarDate; stripeContactId: string | null }): Promise<{ preview: StripeXeroPostingPreview; blockers: Blocker[] }> {
  const grant = await readXeroScopeGrant([XERO_BANK_TRANSACTIONS_OAUTH_SCOPE]);
  // The preview never treats "unread" as "no lock": an unreadable lock is a blocker, and part of the digest.
  const lock: StripeXeroLockRead = grant.state === "not-connected" ? { state: "unreadable" } : await readStripeXeroLock();
  const lockDay = lock.state === "read" ? lock.day : null;
  const feeTaxTreatment = await readStripeFeeTaxTreatment();

  const fees = emptyGroup();
  const payouts = emptyGroup();
  const payoutReturns = emptyGroup();
  const redatedFees: StripeXeroPostingPreview["redatedFees"] = [];
  const heldTransfers: StripeXeroPostingPreview["heldTransfers"] = [];
  let redatedFeeCount = 0;
  let heldTransferCount = 0;
  // Both kinds, whatever is unset: this is what posts once the save passes, and the save refuses while anything is.
  const { truncated } = await readEligibleStripeXeroFacts({
    postFrom: input.postFrom,
    transfers: true,
    fees: true,
    room: () => STRIPE_XERO_PREVIEW_LIMIT - fees.count - payouts.count - payoutReturns.count,
    take: async (fact) => {
      const { stripeId, stripeDate, amountCents } = fact;
      if (fact.queueType === XERO_OUTBOX_STRIPE_FEE_TYPE) {
        addToGroup(fees, fact);
        const plan = planStripeFeeDocument({ feeCents: amountCents, stripeDate, lockDay });
        if (!plan.redated) return;
        redatedFeeCount += 1;
        if (redatedFees.length < PREVIEW_LIST_LIMIT) redatedFees.push({ stripeId, stripeDate, amountCents, documentDate: plan.documentDate });
        return;
      }
      const isPayout = fact.queueType === XERO_OUTBOX_STRIPE_PAYOUT_TYPE;
      addToGroup(isPayout ? payouts : payoutReturns, fact);
      if (planStripePayoutSend({ stripeDate, lockDay }).send) return;
      heldTransferCount += 1;
      if (heldTransfers.length < PREVIEW_LIST_LIMIT) heldTransfers.push({ stripeId, stripeDate, amountCents, kind: isPayout ? "payout" : "payout return" });
    },
    skip: () => {},
  });

  const blockers = await readStartBlockers({ ...input, grant, lock });
  const digest = createHash("sha256")
    .update(JSON.stringify([input.postFrom, input.stripeContactId, fees, payouts, payoutReturns, lock, feeTaxTreatment, redatedFeeCount, heldTransferCount, truncated]))
    .digest("hex");
  return {
    preview: {
      postFrom: input.postFrom, stripeContactId: input.stripeContactId, fees, payouts, payoutReturns, lock, feeTaxTreatment,
      redatedFees, redatedFeeCount, heldTransfers, heldTransferCount, truncated, blockers: blockers.map((blocker) => blocker.text), digest,
    },
    blockers,
  };
}

/** What would post from `postFrom` if it were saved now, and why it could not be. Writes nothing. */
export async function previewStripeXeroPostings(input: { postFrom: CalendarDate; stripeContactId: string | null }): Promise<StripeXeroPostingPreview> {
  return (await buildPreview(input)).preview;
}

// ---------------------------------------------------------------------------
// The settings view
// ---------------------------------------------------------------------------

export interface StripeXeroPostingSettingsView {
  /** False until the recorded Xero sandbox capture releases posting: a start date cannot be saved. */
  released: boolean;
  /** The stored start date, whether or not posting is released. */
  postFrom: string | null;
  stripeContact: StripeXeroContactView | null;
  checks: Array<{ name: string; met: boolean }>;
  feeTaxTreatment: StripeFeeTaxTreatment;
}

/** What the settings card shows on load: what is stored and what posting still needs. */
export async function readStripeXeroPostingSettingsView(): Promise<StripeXeroPostingSettingsView> {
  const [stored, grant, zone, feeTaxTreatment, sweep] = await Promise.all([
    readStoredSettings(prisma),
    readXeroScopeGrant([XERO_BANK_TRANSACTIONS_OAUTH_SCOPE]),
    readClubTimeZoneOutsideRequest(),
    readStripeFeeTaxTreatment(),
    readLastEvidenceSweep(),
  ]);
  // With no start date stored, the checklist is what a start today would need.
  const prerequisites = await readStripeXeroPostingPrerequisites(stored.stripeContactId, stored.postFrom ?? clubToday(zone));
  const contactId = stored.stripeContactId;
  const stripeContact = contactId === null ? null
    : grant.state === "not-connected" ? { id: contactId, name: null, state: "unreadable" as const }
      : await readStripeContact(contactId);
  return {
    released: stripeXeroPostingReleased(),
    postFrom: stored.postFrom,
    stripeContact,
    checks: [
      { name: "Xero connected, with permission to post bank transactions", met: grant.state === "granted" },
      ...prerequisites.map(({ name, met }) => ({ name, met })),
      { name: "A finished sweep of Stripe's balance records", met: sweep !== null },
    ],
    feeTaxTreatment,
  };
}

// ---------------------------------------------------------------------------
// The save
// ---------------------------------------------------------------------------

export type StripeXeroPostingSaveResult =
  | { ok: true; changed: boolean; postFrom: string | null; stripeContactId: string | null }
  /** 409 is the stale preview or a concurrent save: read again. 503 is a read that failed: try again. */
  | { ok: false; status: 400 | 409 | 503; error: string; reasons: string[] };

function refused(status: 400 | 409 | 503, reasons: string[]): StripeXeroPostingSaveResult {
  return { ok: false, status, error: reasons.join(" "), reasons };
}

/** Only when every reason is a failed read is the answer "try again"; one thing to fix makes it a refusal. */
function refusedFor(blockers: readonly Blocker[]): StripeXeroPostingSaveResult {
  return refused(blockers.every((blocker) => blocker.retry) ? 503 : 400, blockers.map((blocker) => blocker.text));
}

const SETTINGS_CHANGED_ELSEWHERE =
  "These settings were changed by someone else after this page read them. Nothing was saved. Reload the page to see them, then try again.";

export interface StripeXeroPostingSettingsInput {
  /** Null switches posting off. */
  postFrom: CalendarDate | null;
  stripeContactId: string | null;
  /** The confirmation tick; read only when the start date is new or changed. */
  confirmed: boolean;
  /** The digest of the preview the treasurer read; read only when the start date is new or changed. */
  previewDigest: string | null;
  /** The settings the officer's screen read before editing: a save over anything else is refused. */
  loaded: { postFrom: CalendarDate | null; stripeContactId: string | null };
  actingMemberId: string;
  request: Request;
}

/**
 * Save the start date and the Stripe supplier contact.
 *
 * A start date that is new or changed must pass every check in the header, in
 * this order: released, nothing missing, ticked, preview still current. A new
 * contact under an unchanged start date must be an active Xero contact, since
 * the next fee names it. Clearing the date, and any contact while it is clear,
 * is always saved, but only over the settings the officer's screen read: a
 * screen left open while someone else saved answers 409, so a stale "no start
 * date" never switches posting off. The row is re-read inside the transaction:
 * a save that landed while this one was being checked refuses it too, so no
 * check is applied to settings other than the ones written over.
 */
export async function saveStripeXeroPostingSettings(input: StripeXeroPostingSettingsInput, db: PrismaClient = prisma): Promise<StripeXeroPostingSaveResult> {
  const stored = await readStoredSettings(db);
  const next: StoredSettings = { postFrom: input.postFrom, stripeContactId: input.stripeContactId?.trim() || null };
  if (next.postFrom === stored.postFrom && next.stripeContactId === stored.stripeContactId) return { ok: true, changed: false, ...stored };
  if (input.loaded.postFrom !== stored.postFrom || input.loaded.stripeContactId !== stored.stripeContactId) return refused(409, [SETTINGS_CHANGED_ELSEWHERE]);

  if (next.postFrom !== null && next.postFrom !== stored.postFrom) {
    if (!stripeXeroPostingReleased()) return refused(400, [STRIPE_XERO_POSTING_NOT_RELEASED_MESSAGE]);
    const { preview, blockers } = await buildPreview({ postFrom: next.postFrom, stripeContactId: next.stripeContactId });
    if (blockers.length > 0) return refusedFor(blockers);
    if (input.confirmed !== true) return refused(400, ["Read the preview and tick the confirmation before saving a start date."]);
    if (input.previewDigest !== preview.digest) return refused(409, ["What would post has changed since the preview was read. Read the new preview, then save again."]);
  } else if (next.postFrom !== null) {
    if (next.stripeContactId === null) return refused(400, ["Fees cannot post without a Stripe supplier contact. Choose one, or clear the start date to switch posting off."]);
    const blocker = contactBlocker(await readStripeContact(next.stripeContactId));
    if (blocker) return refusedFor([blocker]);
  }

  return db.$transaction(async (tx) => writeStripeXeroPostingSettings(tx, { stored, next, actingMemberId: input.actingMemberId, request: input.request }), { isolationLevel: "Serializable" });
}

async function writeStripeXeroPostingSettings(
  tx: Prisma.TransactionClient,
  input: { stored: StoredSettings; next: StoredSettings; actingMemberId: string; request: Request },
): Promise<StripeXeroPostingSaveResult> {
  const { stored, next } = input;
  const current = await readStoredSettings(tx);
  if (current.postFrom !== stored.postFrom || current.stripeContactId !== stored.stripeContactId) {
    return refused(409, [SETTINGS_CHANGED_ELSEWHERE]);
  }
  const data = { postFrom: next.postFrom === null ? null : dateOnlyInstantOf(next.postFrom), stripeContactId: next.stripeContactId, updatedByMemberId: input.actingMemberId };
  await tx.stripeXeroPostingSettings.upsert({ where: { id: STRIPE_XERO_POSTING_SETTINGS_ID }, create: { id: STRIPE_XERO_POSTING_SETTINGS_ID, ...data }, update: data });
  const summary = next.postFrom === stored.postFrom ? "Stripe supplier contact for Xero fee postings changed"
    : next.postFrom === null ? "Stripe fee and payout posting to Xero switched off"
      : `Stripe fee and payout posting to Xero set to start from ${next.postFrom}`;
  await tx.auditLog.create(
    buildStructuredAuditLogCreateArgs({
      action: "STRIPE_XERO_POSTING_SETTINGS_SAVED",
      actor: { memberId: input.actingMemberId },
      entity: { type: "StripeXeroPostingSettings", id: STRIPE_XERO_POSTING_SETTINGS_ID },
      category: "admin",
      severity: "important",
      outcome: "success",
      summary,
      metadata: { before: { ...stored }, after: { ...next } },
      request: getAuditRequestContext(input.request),
    }),
  );
  return { ok: true, changed: true, ...next };
}

// ---------------------------------------------------------------------------
// The health line
// ---------------------------------------------------------------------------

/**
 * What `checkXero` reports. While posting is on: a prerequisite that has gone
 * missing and the bank-transaction scope gone from the connection. Whatever
 * the switch says: payouts held for a locked period and postings that failed,
 * because switching off leaves them waiting for the treasurer; while it is off
 * the advice is to enter each by hand and Resolve, since Retry would cancel it.
 * A grant that cannot be read claims nothing, as the setup check does.
 */
export async function readStripeXeroPostingHealth(): Promise<{ problems: string[] }> {
  const posting = await readStripeXeroPostingSwitch();
  const [setup, failed] = await Promise.all([
    posting.enabled
      ? Promise.all([
        readStripeXeroPostingPrerequisites(posting.stripeContactId, requireCalendarDate(posting.postFrom)),
        readXeroScopeGrant([XERO_BANK_TRANSACTIONS_OAUTH_SCOPE]),
      ])
      : null,
    // `manuallyResolvedAt: null`: a posting resolved in Xero stays FAILED but is done (`INV-INT-025`).
    prisma.xeroSyncOperation.groupBy({ by: ["queueType", "lastErrorCode"], _count: { _all: true }, where: { status: "FAILED", manuallyResolvedAt: null, queueType: { in: [...STRIPE_XERO_QUEUE_TYPES] } } }),
  ]);
  const problems: string[] = [];
  if (setup) {
    const [prerequisites, grant] = setup;
    const unset = unsetStripeXeroPrerequisites(prerequisites);
    if (unset.length > 0) problems.push(`Stripe fee and payout posting is on but cannot post until these are set: ${unset.join("; ")}.`);
    const reconnect = grant.state === "missing" ? xeroReconnectForScopesMessage(grant.missing) : null;
    if (reconnect) problems.push(reconnect);
  }

  const heldOf = (row: (typeof failed)[number]) =>
    isStripeXeroHeldForLock({ fee: row.queueType === XERO_OUTBOX_STRIPE_FEE_TYPE, status: "FAILED", lastErrorCode: row.lastErrorCode });
  const countWhere = (held: boolean) => failed.filter((row) => heldOf(row) === held).reduce((sum, row) => sum + row._count._all, 0);
  const operations = adminMenuPath("xero", { within: ["Xero Operations"] });
  // While posting is off the handler cancels a retried posting as `POSTING_SWITCHED_OFF` with no Xero call
  // (`stripeXeroCancelReason`), and a cancelled one leaves this line, so Retry is not offered as the answer then.
  const retryCancels = "Posting is switched off, so Retry would cancel a posting without sending it: enter it in Xero by hand, then use Resolve in Xero";
  const held = countWhere(true);
  if (held > 0) {
    const heldIs = held === 1 ? "payout or payout return is held because its" : "payouts or payout returns are held because their";
    problems.push(posting.enabled
      ? `${held} Stripe ${heldIs} period is locked in Xero: unlock the period and Retry, or Resolve in Xero, under ${operations}.`
      : `${held} Stripe ${heldIs} period is locked in Xero. ${retryCancels}, under ${operations} (or switch posting on again first).`);
  }
  const other = countWhere(false);
  if (other > 0) {
    const failedLine = `${other} Stripe fee or payout ${other === 1 ? "posting" : "postings"} failed: see ${operations}.`;
    problems.push(posting.enabled ? failedLine : `${failedLine} ${retryCancels} (or switch posting on again first).`);
  }
  return { problems };
}
