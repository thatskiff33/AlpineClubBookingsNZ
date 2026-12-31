/**
 * #4434 (`INV-PAY-139`): how a change-capture receipt splits one capture across
 * the invoices that bill it. Pure. The worker
 * (`additional-capture-xero-receipt.ts`) reads Xero and sends; this decides the
 * cents and recognises a plan already stored.
 */
import type { AdditionalCaptureReceiptLeg, AdditionalCaptureReceiptPlan, AdditionalCaptureReceiptTarget } from "@/lib/additional-capture-receipt-payload";
import type { CaptureRecorder } from "@/lib/additional-capture-recorder";
import { asRecord } from "@/lib/xero-json";

/** What one invoice can take of the capture, as Xero shows it now. */
export type ReceiptCandidate = {
  target: AdditionalCaptureReceiptTarget;
  invoiceId: string;
  /** Cents this capture may be recorded against; 0 when it can take none. */
  roomCents: number;
};

/**
 * The capture across the candidates, in order, each capped at its own room.
 * An invoice with no room is skipped. Nothing is recorded past a room, and the
 * same invoice is never a second leg.
 */
export function fillAdditionalCaptureReceiptLegs(
  capturedCents: number,
  candidates: readonly ReceiptCandidate[],
): AdditionalCaptureReceiptLeg[] {
  if (!Number.isInteger(capturedCents) || capturedCents <= 0) return [];
  const legs: AdditionalCaptureReceiptLeg[] = [];
  const seen = new Set<string>();
  let left = capturedCents;
  for (const candidate of candidates) {
    if (left <= 0) break;
    if (!Number.isInteger(candidate.roomCents) || candidate.roomCents <= 0 || seen.has(candidate.invoiceId)) continue;
    seen.add(candidate.invoiceId);
    const amountCents = Math.min(left, candidate.roomCents);
    legs.push({ target: candidate.target, invoiceId: candidate.invoiceId, amountCents });
    left -= amountCents;
  }
  return legs;
}

/** The stored plan. Its top-level fields are the first leg, so an older release reads that leg alone. */
export function buildStoredReceiptPlan(input: {
  legs: readonly AdditionalCaptureReceiptLeg[];
  capturedCents: number;
  date: string;
  targetInvoiceIds: readonly string[];
  /** #4380: the sweep's share left out of `capturedCents`. */
  creditReleaseCents: number;
  /** ALP-1328: the paying invoices whose cents were left out of `capturedCents`. */
  payingOperationIds?: readonly string[];
  disputed?: AdditionalCaptureReceiptPlan["disputed"];
}): AdditionalCaptureReceiptPlan {
  const first = input.legs[0];
  if (!first) throw new Error("A receipt plan needs a leg");
  return {
    target: first.target,
    invoiceId: first.invoiceId,
    amountCents: first.amountCents,
    capturedCents: input.capturedCents,
    date: input.date,
    legs: input.legs.map((leg) => ({ ...leg })),
    targetInvoiceIds: [...input.targetInvoiceIds],
    creditReleaseCents: input.creditReleaseCents,
    ...(input.payingOperationIds?.length ? { payingOperationIds: [...input.payingOperationIds] } : {}),
    ...(input.disputed ? { disputed: input.disputed } : {}),
  };
}

type ReceiptTargetRead = {
  kind: AdditionalCaptureReceiptTarget;
  operation: { id: string } | null;
  link: { active: boolean; xeroObjectId: string } | null;
};

/**
 * The targets that can be read in Xero, in order, and what is missing.
 * `missingFirst`: the first target is not in Xero, or there is none, so nothing is decided. A
 * missing GAP invoice is passed over and named (`missingGap`, ALP-1328
 * `INV-PAY-191`), so the worker can hold the payment for it; past any other
 * missing invoice, and on a cancelled booking, nothing is recorded, because its
 * room cannot be read. Pure.
 */
export function receiptCandidates<T extends ReceiptTargetRead>(
  targets: readonly T[],
  { primaryInvoiceId, cancelled }: { primaryInvoiceId: string; cancelled: boolean },
) {
  const candidates: Array<{ target: AdditionalCaptureReceiptTarget; invoiceId: string }> = [];
  const operationByInvoice = new Map<string, NonNullable<T["operation"]>>();
  let missingGap: { operationId: string | null } | null = null;
  for (const target of targets) {
    if (target.kind === "PRIMARY_INVOICE") {
      // #4324 (`INV-PAY-144`): on a cancelled booking the receipt is capped at the
      // invoice billing the change; nothing spills onto the booking's own invoice.
      if (!cancelled || candidates.length === 0) candidates.push({ target: "PRIMARY_INVOICE", invoiceId: primaryInvoiceId });
      continue;
    }
    const invoiceId = target.link?.active ? target.link.xeroObjectId : null;
    if (!invoiceId) {
      const missing = { operationId: target.operation?.id ?? null };
      if (candidates.length === 0) return { candidates, operationByInvoice, missingGap, missingFirst: missing };
      if (target.kind !== "GAP_INVOICE" || cancelled) break;
      missingGap = missing;
      continue;
    }
    if (target.operation) operationByInvoice.set(invoiceId, target.operation);
    candidates.push({ target: target.kind, invoiceId });
  }
  return { candidates, operationByInvoice, missingGap, missingFirst: candidates.length === 0 ? { operationId: null } : null };
}

/**
 * The receipt's target list as the decision it stores, in order: each invoice's
 * Xero id, or `pending:<outbox operation>` for one not in Xero yet. Keeping the
 * pending one means an invoice moved onto the capture before it reaches Xero
 * still changes the list, so the plan store sees `target-moved`.
 */
export function invoiceIdsForReceiptTargets(
  targets: readonly { kind: string; operation?: { id: string } | null; link?: { active: boolean; xeroObjectId: string } | null }[],
  primaryInvoiceId: string,
): string[] {
  const ids: string[] = [];
  for (const target of targets) {
    const invoiceId =
      target.kind === "PRIMARY_INVOICE"
        ? primaryInvoiceId
        : target.link?.active
          ? target.link.xeroObjectId
          : `pending:${target.operation?.id ?? target.kind}`;
    if (!ids.includes(invoiceId)) ids.push(invoiceId);
  }
  return ids;
}

/** Whether two ordered invoice lists are the decision the receipt stored. */
export function sameInvoiceIds(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((id, index) => id === right[index]);
}

/** Every planned leg has an active payment link naming its invoice. */
export function linkedReceiptLegCount(
  legs: readonly { invoiceId: string }[],
  links: readonly { metadata: unknown }[],
): number {
  const linked = new Set(
    links.flatMap((link) => {
      const invoiceId = asRecord(link.metadata)?.invoiceId;
      return typeof invoiceId === "string" ? [invoiceId] : [];
    }),
  );
  return legs.filter((leg) => linked.has(leg.invoiceId)).length;
}

/** Every planned invoice, rather than merely the same number of links. */
export function everyPlannedLegLinked(
  legs: readonly { invoiceId: string }[],
  links: readonly { metadata: unknown }[],
): boolean {
  return legs.length > 0 && linkedReceiptLegCount(legs, links) === legs.length;
}

/**
 * Another writer that now records a capture whose receipt already stored its
 * plan, or null where the plan still stands. Pure. A paying invoice the plan
 * left its own cents to is no rival (a booking cancelled since reads it as the
 * whole capture's recorder, ALP-1328). One the plan did not know of is: always
 * where the paying invoices record the whole capture, else where they and the
 * plan's payments together would come to more than was captured (ALP-1370).
 */
export function rivalOfStoredPlan(
  recorder: CaptureRecorder,
  plan: AdditionalCaptureReceiptPlan | null,
  capturedCents: number,
): { kind: CaptureRecorder["kind"]; operationId: string | null } | null {
  const planned = plan?.payingOperationIds ?? [];
  if (recorder.kind === "receipt") {
    const unplanned = recorder.payingOperationIds?.find((id) => !planned.includes(id));
    if (!plan || !unplanned) return null;
    const planCents = plan.legs.reduce((sum, leg) => sum + leg.amountCents, 0);
    if (!recorder.namingUnreadable && planCents + recorder.alreadyRecordedCents <= capturedCents) return null;
    return { kind: "supplementary-invoice", operationId: unplanned };
  }
  if (recorder.kind === "supplementary-invoice" && recorder.operationId && planned.includes(recorder.operationId)) {
    const unplanned = recorder.payingOperationIds?.find((id) => !planned.includes(id));
    return unplanned ? { kind: recorder.kind, operationId: unplanned } : null;
  }
  return { kind: recorder.kind, operationId: "operationId" in recorder ? recorder.operationId : null };
}
