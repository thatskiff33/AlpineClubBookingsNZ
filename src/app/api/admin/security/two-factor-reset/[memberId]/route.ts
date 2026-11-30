import { NextResponse } from "next/server";

import { isFullAdmin } from "@/lib/access-roles";
import { getAuditRequestContext } from "@/lib/audit";
import { sendOfficerFactorResetEmail } from "@/lib/email/account";
import logger from "@/lib/logger";
import { factorResetAvailable } from "@/lib/factor-reset-availability";
import { loadEffectiveModuleFlags } from "@/lib/module-settings";
import { clearMemberSecondFactors } from "@/lib/officer-factor-reset";
import { requireRecentAuth } from "@/lib/require-recent-auth";
import { requireAdmin } from "@/lib/session-guards";

/**
 * A Full Admin resets another member's lost authenticator and passkeys (#4618).
 *
 * Open while the club-wide two-factor module is on or officer sign-in is
 * switched on (`factorResetAvailable`); 404 otherwise. Listed in
 * `STEP_UP_ROUTES` (#4619), and the fresh proof is asked for in both states,
 * not only once the switch is on. Order: availability, Full Admin, fresh
 * proof, not yourself, then the write.
 */
export async function POST(
  request: Request,
  context: { params: Promise<{ memberId: string }> },
) {
  if (!factorResetAvailable((await loadEffectiveModuleFlags()).twoFactor)) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const guard = await requireAdmin({ permission: { area: "support", level: "edit" } });
  if (!guard.ok) return guard.response;
  if (!isFullAdmin(guard.session.user)) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const recent = await requireRecentAuth({ whileReleaseOff: true });
  if (!recent.ok) return recent.response;

  const { memberId } = await context.params;
  if (memberId === guard.session.user.id) {
    return NextResponse.json(
      { error: "You cannot reset your own second factor." },
      { status: 400 },
    );
  }

  const cleared = await clearMemberSecondFactors({
    memberId,
    actor: { kind: "admin", memberId: guard.session.user.id },
    request: getAuditRequestContext(request),
  });
  if (!cleared.ok) {
    const status = cleared.reason === "kiosk" ? 400 : 404;
    const error =
      cleared.reason === "kiosk"
        ? "The lodge kiosk has no second factor to reset."
        : "Member not found";
    return NextResponse.json({ error }, { status });
  }

  try {
    await sendOfficerFactorResetEmail(cleared.email, cleared.firstName);
  } catch (error) {
    logger.error(
      { err: error, memberId: cleared.memberId },
      "Officer factor reset committed but the email was not queued",
    );
  }

  return NextResponse.json({ ok: true });
}
