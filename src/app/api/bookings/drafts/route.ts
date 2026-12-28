import { NextResponse } from "@/lib/member-booking-reply";
import { auth } from "@/lib/auth";
import { requireActiveSessionUser } from "@/lib/session-guards";
import { listMemberDraftSummaries } from "@/lib/member-draft-summary";

export async function GET() {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthorised" }, { status: 401 });
  }
  const inactiveResponse = await requireActiveSessionUser(session.user.id);
  if (inactiveResponse) {
    return inactiveResponse;
  }

  // The website and an AI app connection (ALP-653) are sent the same narrow
  // summary: no dietary, consent or internal columns.
  return NextResponse.json({ drafts: await listMemberDraftSummaries(session.user.id, new Date()) });
}
