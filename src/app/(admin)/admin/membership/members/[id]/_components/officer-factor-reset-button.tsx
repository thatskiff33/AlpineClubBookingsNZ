"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useSession } from "next-auth/react";

import { fetchWithRecentAuth } from "@/components/confirm-its-you";
import { FocusedActionError } from "@/components/focused-action-error";
import { Button } from "@/components/ui/button";
import { isKioskSessionMember } from "@/lib/member-roles";
import { factorResetAvailable } from "@/lib/factor-reset-availability";
import { loadRefusalFromBody } from "@/hooks/use-section-edit-state";
import { apiErrorCodeFromBody, readApiErrorBody, refusalMessageOr } from "@/lib/api-error-message";
import { REAUTH_REQUIRED_CODE } from "@/lib/recent-auth";

const RESET_FALLBACK = "The reset did not run.";
// Both bare 403s this route gives (no support edit access, or not a Full Admin)
// mean the same thing to the officer, so a bare 403 reads as this sentence the
// way a card's refused read reads as its own (`loadRefusalFromBody`, #5347).
const RESET_FORBIDDEN = "Only a Full Admin can reset two-factor sign-in.";

/**
 * The reset button where it may be offered: the club-wide two-factor module
 * is on or officer sign-in is switched on (`factorResetAvailable`, the rule
 * the route answers by), the viewer is a Full Admin, it is not their own
 * account, and the member is not the lodge kiosk. Otherwise nothing.
 */
export function OfficerFactorResetSlot({
  member,
  isSelf,
  actorIsFullAdmin,
}: {
  member: Parameters<typeof isKioskSessionMember>[0] & { id: string };
  isSelf: boolean;
  actorIsFullAdmin: boolean;
}) {
  // The viewer's `twoFactorRequired` session claim is the club-wide module.
  const twoFactorModuleOn = useSession().data?.user?.twoFactorRequired === true;
  if (!factorResetAvailable(twoFactorModuleOn) || !actorIsFullAdmin || isSelf) return null;
  if (isKioskSessionMember(member)) return null;
  return <OfficerFactorResetButton memberId={member.id} />;
}

/**
 * Full Admin only. Resets another member's authenticator and passkeys (#4618).
 * The member never sees this control, and it is not offered on your own account
 * or on the lodge kiosk.
 */
export function OfficerFactorResetButton({ memberId }: { memberId: string }) {
  const router = useRouter();
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState("");
  const [failure, setFailure] = useState("");

  async function reset() {
    setPending(true);
    setMessage("");
    setFailure("");
    try {
      const response = await fetchWithRecentAuth(
        `/api/admin/security/two-factor-reset/${memberId}`,
        { method: "POST", credentials: "same-origin" },
      );
      if (!response.ok) {
        const body = await readApiErrorBody(response);
        // #5347: a worded 403 keeps its sentence and a bare one says only a
        // Full Admin may reset; a 4xx shows the route's sentence, a 5xx our own.
        setFailure(
          apiErrorCodeFromBody(body) === REAUTH_REQUIRED_CODE
            ? "The reset needs you to confirm it's you first."
            : refusalMessageOr(
                loadRefusalFromBody(response.status, body, RESET_FALLBACK, RESET_FORBIDDEN),
                RESET_FALLBACK,
              ),
        );
        return;
      }
      setMessage("Their authenticator and passkeys were reset, and their sessions ended.");
      router.refresh();
    } catch {
      setFailure(RESET_FALLBACK);
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="space-y-2 border-t pt-4">
      <Button type="button" variant="outline" size="sm" disabled={pending} onClick={() => void reset()}>
        {pending ? "Resetting…" : "Reset two-factor"}
      </Button>
      <p className="text-xs text-muted-foreground">
        Ends their sessions and emails them. Their next sign-in goes to set-up,
        with no new grace period.
      </p>
      {/* Success is polite; a failure is an alert, styled as one (#4620).
          Always mounted so it is announced; out of the layout while empty. */}
      <p role="status" className={message ? "text-sm" : "sr-only"}>
        {message}
      </p>
      <FocusedActionError id={`factor-reset-error-${memberId}`} error={failure} />
    </div>
  );
}
