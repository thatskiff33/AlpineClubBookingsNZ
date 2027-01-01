import type { Prisma } from "@prisma/client";
import { z } from "zod";
import { decodeRawRows } from "../../raw-sql-rows";
import { MemberMoneyApplicationState, type ApplicationObligation, type ApplicationState } from "./application-state";
import { MemberMoneyPlanError } from "./plan";
type Db = Prisma.TransactionClient;

/** Payment is the mutable serialization point; immutable journal rows are never locked. */
export async function lockMemberMoneyPayment(db: Db, bookingId: string): Promise<void> {
  if ((await lockMemberMoneyPaymentRows(db, bookingId)) !== 1) throw new MemberMoneyPlanError([`booking ${bookingId} has no unique Payment row`]);
}

/**
 * The same row lock, counting the rows it took instead of refusing. A caller that must decide a skip before the
 * store refuses (the credit application door, #4517) locks early with this and leaves the refusal to the store.
 */
export async function lockMemberMoneyPaymentRows(db: Db, bookingId: string): Promise<number> {
  return db.$executeRaw`SELECT 1 FROM "Payment" WHERE "bookingId" = ${bookingId} FOR NO KEY UPDATE`;
}

/** Exact source and family projections, scoped to a booking; no receipt is selected by amount or time. */
export async function readMemberMoneyApplicationState(db: Db, bookingId: string): Promise<ApplicationState> {
  const rows = await db.$queryRaw`SELECT public.member_money_application_state(${bookingId}::text) AS state`;
  return decodeRawRows(rows, z.object({ state: MemberMoneyApplicationState }), "member money application state")[0]!.state;
}

/**
 * #5668: the refund debts of many bookings in one read, by booking, each as `readMemberMoneyApplicationState` gives it
 * (a debt is a booking's when one of its lines is). That function scans the whole journal per call, so the nightly
 * check cannot ask it booking by booking. A debt with lines on two of the bookings is under both.
 */
export async function readRefundObligationsOfBookings(db: Pick<Db, "memberMoneyObligation">, bookingIds: readonly string[]): Promise<Map<string, ApplicationObligation[]>> {
  const onBookings = { bookingId: { in: [...bookingIds] } };
  const rows = await db.memberMoneyObligation.findMany({ where: { kind: "REFUND", lines: { some: onBookings } }, orderBy: { id: "asc" },
    select: { id: true, obligationKey: true, kind: true, faceCents: true, debtorKind: true, memberId: true, organisationId: true,
      journal: { select: { currency: true } }, lines: { where: onBookings, select: { bookingId: true } } } });
  const result = new Map<string, ApplicationObligation[]>(bookingIds.map((id) => [id, []]));
  for (const { obligationKey, journal, lines, ...row } of rows) {
    const obligation = { ...row, key: obligationKey, currency: journal.currency };
    for (const bookingId of new Set(lines.map((line) => line.bookingId))) if (bookingId !== null) result.get(bookingId)!.push(obligation);
  }
  return result;
}

/** One string a line's immutable evidence keeps under a key; null when it keeps none there. The one reader of it (`INV-SSOT`). */
export function evidenceString(evidence: unknown, key: string): string | null {
  const value = evidence !== null && typeof evidence === "object" && !Array.isArray(evidence) ? (evidence as Record<string, unknown>)[key] : null;
  return typeof value === "string" ? value : null;
}

/**
 * WHERE A LINE'S IMMUTABLE EVIDENCE NAMES ITS PAYMENT INTENT (`INV-SSOT`): a receipt's key and a refund's. Every writer
 * of such a line and every reader here spell them from this; the migration's two functions read the same two, which
 * `member-money-database-shape.test.ts` pins against its text.
 */
export const CAPTURE_EVIDENCE_KEYS = { receipt: "stripePaymentIntentId", refund: "paymentIntentId" } as const;
/** Where a group receipt's own bank cash line names the Xero invoice it paid (ALP-1418). */
export const GROUP_RECEIPT_INVOICE_EVIDENCE_KEY = "xeroInvoiceId";
type CaptureEvidenceKey = (typeof CAPTURE_EVIDENCE_KEYS)[keyof typeof CAPTURE_EVIDENCE_KEYS];

/** The payment intent a line's immutable evidence names, under its receipt's key or its refund's. */
export const evidenceIntent = (evidence: unknown, key: CaptureEvidenceKey): string | null => evidenceString(evidence, key);

/**
 * The card capture a line's cash came from or went back to, as `member_money_application_state` reads it. A receipt no
 * PaymentTransaction holds (M6b, #4518: a group organiser's, a superseded intent's) and a refund no PaymentRefund holds
 * keep theirs as their own line's evidence.
 */
export async function sourceCapture(db: Db, { kind, id }: { kind: string; id: string }, evidence: unknown, bookingId: string): Promise<string | null> {
  if (kind === "PROVIDER_FACT") return evidenceIntent(evidence, CAPTURE_EVIDENCE_KEYS.receipt);
  if (kind !== "PAYMENT" && kind !== "REFUND") return null;
  const source = kind === "PAYMENT"
    ? await db.paymentTransaction.findUnique({ where: { id }, select: { stripePaymentIntentId: true, payment: { select: { bookingId: true } } } })
    : await db.paymentRefund.findUnique({ where: { stripeRefundId: id }, select: { stripePaymentIntentId: true, payment: { select: { bookingId: true } } } });
  const rowless = source || kind === "PAYMENT" ? null : evidenceIntent(evidence, CAPTURE_EVIDENCE_KEYS.refund);
  if (rowless) return rowless;
  if (!source || source.payment.bookingId !== bookingId) throw new MemberMoneyPlanError(["application cash source must belong to its booking"]);
  return source.stripePaymentIntentId;
}
