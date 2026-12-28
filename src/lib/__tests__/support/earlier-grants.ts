import { requireCalendarDate } from "@/lib/club-time";
import type { EarlierGrant } from "@/lib/xero-cash-credit-earlier-grants";

/** An ordinary grant as a document's backing counts it, for the pure judgement tests (`INV-PAY-173`). */
export const earlierGrant = (amountCents: number, over: Partial<EarlierGrant> = {}): EarlierGrant => ({
  requestId: "grant", memberId: "m1", amountCents, grantedOn: requireCalendarDate("2026-06-20"), pending: false, confirmedDifferent: false,
  roomCents: amountCents, adviceCents: amountCents, namedHereCents: 0, marks: [], namedDeductions: [], ...over,
});

/** `totalCents` of grants, `pendingCents` of them on a request still waiting for approval. */
export const earlierGrants = (totalCents: number, pendingCents = 0): EarlierGrant[] => [
  ...(totalCents > pendingCents ? [earlierGrant(totalCents - pendingCents)] : []),
  ...(pendingCents > 0 ? [earlierGrant(pendingCents, { requestId: "request", pending: true })] : []),
];
