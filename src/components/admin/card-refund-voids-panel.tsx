"use client";

import Link from "next/link";
import { FileX2 } from "lucide-react";

import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { useClubFormat } from "@/components/club-format-provider";
import { useClubTime } from "@/components/club-time-provider";
import { adminHref, type AdminPageAnchor } from "@/lib/admin-hubs";
import {
  BANK_REFUND_VOID_NOTES_ENDED,
  bankRefundVoidNoteEnded,
  CARD_REFUND_VOIDS_TITLE,
  RETIRED_NOTE_NO_NEW_NOTE,
} from "@/lib/bank-refund-void-follow-up-copy";
import { formatCents } from "@/lib/utils";

/** The panel's element id: the Stuck States page's registry anchor, which its stuck-state row links to. */
export const CARD_REFUND_VOIDS_ANCHOR: AdminPageAnchor<"stuck-states"> = "card-refund-voids";

/** The app knows how much of a payment's refunds no note covers, not which refund the voided note was for. */
const MAY_BE_A_LATER_REFUND = "That may include a refund made after this note, so check the payment's refunds before you answer.";

/** One note an officer is asked about, as `listCardRefundVoidsToAnswer` (`card-refund-void-scan.ts`) returns it. */
export interface CardRefundVoidPanelRow {
  linkId: string;
  bookingId: string;
  bookingReference: string;
  creditNoteNumber: string | null;
  heldCents: number;
  noteAmountCents: number | null;
  foundVoidedAt: string;
  retiredNotFoundInXero: boolean;
}

/**
 * #6010 (owner decision, 24 Dec 2026, `INV-ADDPAY-069`): card refunds whose
 * Xero credit note was voided or retired. The app raises nothing in its place
 * until an officer answers. `finance:view` to see. Read-only: the three answers
 * come in the next release, and the panel says so rather than leave an officer
 * looking for a button.
 */
export function CardRefundVoidsPanel({ rows }: { rows: readonly CardRefundVoidPanelRow[] }) {
  const format = useClubFormat();
  const clubTime = useClubTime();
  if (rows.length === 0) return null;
  return (
    <Card id={CARD_REFUND_VOIDS_ANCHOR}>
      <CardHeader>
        <CardTitle headingLevel={2} className="flex items-center gap-2 text-lg">
          <FileX2 className="h-5 w-5 text-muted-foreground" />
          {CARD_REFUND_VOIDS_TITLE}
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground" data-testid="card-refund-voids-intro">
          Each of these card payments had a refund credit note that {BANK_REFUND_VOID_NOTES_ENDED}. The amount is how much
          of the payment&apos;s refunds now has no credit note. The refunds stay recorded, because the money went back to
          the member. The app makes no new credit note by itself.
        </p>
        <p className="text-sm font-medium text-warning-11" data-testid="card-refund-voids-answers-coming">
          You cannot answer these here yet: the answer buttons are coming in the next update. Please wait for them before
          making a credit note in Xero. If one has already been made by hand, keep its number so you can record it here.
        </p>
        <ul className="space-y-2" aria-label={CARD_REFUND_VOIDS_TITLE}>
          {rows.map((row) => (
            <li key={row.linkId} className="rounded-md border bg-muted p-2">
              <div className="text-sm font-medium">
                <Link href={`${adminHref("bookings")}/${row.bookingId}`} className="underline">
                  Booking {row.bookingReference}
                </Link>
                {": "}
                {formatCents(row.heldCents, format)}
              </div>
              <div className="text-xs text-muted-foreground">
                Xero credit note {row.creditNoteNumber ?? "(no number)"}{" "}
                {bankRefundVoidNoteEnded(row.retiredNotFoundInXero, clubTime.instantDate(new Date(row.foundVoidedAt)))}.
                {row.retiredNotFoundInXero ? ` ${RETIRED_NOTE_NO_NEW_NOTE}` : ""}
              </div>
              {row.noteAmountCents === null ? (
                <div className="text-xs text-muted-foreground">
                  The app cannot read the note&apos;s own amount. {formatCents(row.heldCents, format)} of this payment&apos;s refunds now has
                  no credit note. {MAY_BE_A_LATER_REFUND}
                </div>
              ) : row.noteAmountCents !== row.heldCents ? (
                <div className="text-xs text-muted-foreground">
                  The note was for {formatCents(row.noteAmountCents, format)}. {formatCents(row.heldCents, format)} of this payment&apos;s refunds
                  now has no credit note. {MAY_BE_A_LATER_REFUND}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}
