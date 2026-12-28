import { useClubFormat } from "@/components/club-format-provider";
import { formatCents } from "@/lib/utils";
import { waitingShareCentsOf } from "@/lib/xero-supplementary-invoice-attempts";

/**
 * ALP-1179: names the settled share a repeat of an unanswered extra invoice was
 * made for, on the row that ended without billing it. The settlement bills or
 * records the share itself, unless the app stopped first: the booking's history
 * says which. Rendered by both Xero panels, beside Mark failed too.
 */
export function XeroWaitingShareNotice({ operation }: { operation: Parameters<typeof waitingShareCentsOf>[0] }) {
  const format = useClubFormat();
  const cents = waitingShareCentsOf(operation);
  if (cents === null) return null;
  const amount = formatCents(cents, format);
  return (
    <p className="text-sm">
      A settled share of {amount} was waiting on this invoice, and is not on it. Look in the booking&apos;s history and at its invoices in Xero: if neither shows that share billed or left to an officer, the app stopped first, and the {amount} is still to bill.
    </p>
  );
}
