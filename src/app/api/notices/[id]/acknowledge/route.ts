import { NextResponse } from "next/server";
import { getNoticeForMember } from "@/lib/notices";
import { ensureNoticeReceipt } from "@/lib/notice-receipts";
import { prisma } from "@/lib/prisma";
import { requireActiveSession } from "@/lib/session-guards";

/**
 * Record the acting member's acknowledgement of a notice that requires it.
 * memberId comes FROM THE SESSION ONLY. Audience is re-checked (404 if not
 * visible). Only valid when the notice requiresAcknowledgement. acknowledgedAt
 * is stamped once and never overwritten; readAt is preserved. Idempotent.
 */
export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireActiveSession();
  if (!guard.ok) {
    return guard.response;
  }
  const memberId = guard.session.user.id;
  const { id } = await params;

  const notice = await getNoticeForMember(memberId, id);
  if (!notice) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  if (!notice.requiresAcknowledgement) {
    return NextResponse.json(
      { error: "This notice does not require acknowledgement" },
      { status: 400 },
    );
  }

  const now = new Date();
  // Ensure a receipt exists (stamping both readAt and acknowledgedAt if brand
  // new), then set acknowledgedAt exactly once on one that was only opened, via
  // a null-guarded updateMany, so a repeat POST never moves the first
  // acknowledgement time.
  await ensureNoticeReceipt({ noticeId: id, memberId, readAt: now, acknowledgedAt: now });
  await prisma.noticeReadReceipt.updateMany({
    where: { noticeId: id, memberId, acknowledgedAt: null },
    data: { acknowledgedAt: now },
  });

  return NextResponse.json({ ok: true });
}
