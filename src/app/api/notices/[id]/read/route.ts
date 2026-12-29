import { NextResponse } from "next/server";
import { getNoticeForMember } from "@/lib/notices";
import { ensureNoticeReceipt } from "@/lib/notice-receipts";
import { requireActiveSession } from "@/lib/session-guards";
import { connectionJson } from "@/lib/mcp-connection-request";
import { NOTICE_READ_CONNECTION_SHAPE } from "@/lib/connection-shapes";
import { noticeIdParamsSchema } from "@/lib/notices-shared";

/**
 * Record that the acting member has opened a notice. memberId comes FROM THE
 * SESSION ONLY (never the body). Audience is re-checked via getNoticeForMember,
 * so an out-of-audience or non-existent notice returns 404 (indistinguishable).
 * A repeat POST, even at the same moment, keeps the first-open timestamp.
 *
 * Fired by the client <MarkNoticeRead> component on detail-page mount — never a
 * server-render side effect, so a Link prefetch can never forge a read. Also
 * the AI app action `mark_notice_read` (ALP-718).
 */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireActiveSession();
  if (!guard.ok) {
    return guard.response;
  }
  const memberId = guard.session.user.id;
  const parsedParams = noticeIdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }
  const { id } = parsedParams.data;

  const notice = await getNoticeForMember(memberId, id);
  if (!notice) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  await ensureNoticeReceipt({ noticeId: id, memberId });

  return connectionJson(request, { ok: true }, NOTICE_READ_CONNECTION_SHAPE);
}
