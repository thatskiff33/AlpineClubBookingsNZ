"use client";

import { Copy } from "lucide-react";
import { useMemo, useState } from "react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { UncoveredNightsList } from "@/components/uncovered-nights-list";
import { uncoveredChildrenAsked, type UncoveredChildNights } from "@/lib/adult-supervision-question";
import {
  ADMIN_VIEW_ONLY_ACTION_REASON,
  useAdminAreaEditAccess,
} from "@/hooks/use-admin-area-edit-access";
import { sendWrite, type WriteWording } from "@/hooks/refused-write";
import { formatDateOnly } from "@/lib/date-only";
import { unverifiedWriteMessage } from "@/lib/unverified-write-copy";

const COPY_WRITE: WriteWording = {
  failed: "Failed to copy booking",
  outcome: "the booking was copied",
  // The Bookings list leaves drafts out until its Status filter asks for them.
  check: "Open Bookings, set Status to Draft and look for the new dates before trying again.",
  contended: true,
};
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function parseDateOnly(date: string) {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function addDaysDateOnly(date: string, days: number) {
  const parsed = parseDateOnly(date);
  if (!parsed) return "";
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return formatDateOnly(parsed);
}

function getNights(checkIn: string, checkOut: string) {
  const start = parseDateOnly(checkIn);
  const end = parseDateOnly(checkOut);
  if (!start || !end) return 0;
  return Math.max(0, Math.round((end.getTime() - start.getTime()) / MS_PER_DAY));
}

export function CopyBookingButton({
  bookingId,
  sourceCheckIn,
  sourceCheckOut,
  minCheckIn,
}: {
  bookingId: string;
  sourceCheckIn: string;
  sourceCheckOut: string;
  minCheckIn: string;
}) {
  const router = useRouter();
  // Copy writes /api/admin/bookings/[id]/copy (bookings area). A view-only
  // bookings admin can see the button but cannot open the dialog (#1997).
  const canEdit = useAdminAreaEditAccess("bookings");
  const [open, setOpen] = useState(false);
  const [checkIn, setCheckIn] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState("");
  /** The check-in whose copy would leave a child with no adult, and which nights. */
  const [asked, setAsked] = useState<{ checkIn: string; children: UncoveredChildNights[] } | null>(null);
  const [reason, setReason] = useState("");
  const question = asked?.checkIn === checkIn ? asked : null;
  const nights = useMemo(
    () => getNights(sourceCheckIn, sourceCheckOut),
    [sourceCheckIn, sourceCheckOut],
  );
  const checkOut = checkIn ? addDaysDateOnly(checkIn, nights) : "";

  async function handleCopy() {
    if (!canEdit || !checkIn || submitting || (question && !reason.trim())) return;

    setError("");
    setSubmitting(true);
    const reply = await sendWrite(
      () =>
        fetch(`/api/admin/bookings/${bookingId}/copy`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ checkIn, ...(question ? { adultSupervisionReason: reason.trim() } : {}) }),
        }),
      COPY_WRITE,
    );
    setSubmitting(false);
    if (!reply.ok) {
      const children = uncoveredChildrenAsked(reply.status, reply.body);
      if (children) {
        setReason("");
        setAsked({ checkIn, children });
        return;
      }
      setError(reply.message);
      return;
    }
    const { bookingId: copyId } = reply.body;
    if (typeof copyId !== "string") {
      setError(unverifiedWriteMessage(COPY_WRITE.outcome, COPY_WRITE.check));
      return;
    }
    setOpen(false);
    router.push(`/bookings/${copyId}`);
    router.refresh();
  }

  return (
    <Dialog open={open} onOpenChange={(nextOpen) => !submitting && setOpen(nextOpen)}>
      <DialogTrigger asChild>
        <Button
          variant="outline"
          disabled={!canEdit}
          title={canEdit === false ? ADMIN_VIEW_ONLY_ACTION_REASON : undefined}
        >
          <Copy className="mr-2 h-4 w-4" />
          Copy Booking
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Copy Booking</DialogTitle>
        </DialogHeader>
        <div className="space-y-4">
          <div className="space-y-1">
            <Label htmlFor="copy-booking-check-in">New Check-in</Label>
            <Input
              id="copy-booking-check-in"
              type="date"
              value={checkIn}
              min={minCheckIn}
              onChange={(event) => setCheckIn(event.target.value)}
            />
          </div>
          {checkOut ? (
            <div className="rounded-md border p-3 text-sm">
              <div className="flex justify-between">
                <span className="text-muted-foreground">New Check-out</span>
                <span className="font-medium">{checkOut}</span>
              </div>
              <div className="mt-1 flex justify-between">
                <span className="text-muted-foreground">Nights</span>
                <span className="font-medium">{nights}</span>
              </div>
            </div>
          ) : null}
          {question ? (
            <div className="space-y-2 rounded-md border border-warning-6 bg-warning-3 p-3 text-sm text-warning-11">
              <div role="alert">
                <p className="font-medium">A child is staying with no adult</p>
                <UncoveredNightsList id="copy-booking-nights" className="mt-2" childNights={question.children} />
                <p className="mt-2">
                  You can still copy this booking. Say why it is alright. Your reason and your name are
                  recorded against the booking, and the member can read this reason on their booking.
                </p>
              </div>
              <Label htmlFor="copy-booking-supervision-reason">Reason</Label>
              <Textarea
                id="copy-booking-supervision-reason"
                aria-describedby="copy-booking-nights"
                className="bg-card"
                rows={3}
                maxLength={500}
                value={reason}
                onChange={(event) => setReason(event.target.value)}
              />
            </div>
          ) : null}
          {error ? (
            <div className="rounded-md bg-danger-3 p-3 text-sm text-danger-11">
              {error}
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setOpen(false)}
            disabled={submitting}
          >
            Cancel
          </Button>
          <Button type="button" onClick={handleCopy} disabled={!checkIn || submitting || Boolean(question && !reason.trim())}>
            {submitting ? "Copying..." : question ? "Record the reason and create draft" : "Create Draft"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
