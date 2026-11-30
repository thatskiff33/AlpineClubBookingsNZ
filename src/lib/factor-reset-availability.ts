/**
 * When a lost second factor can be reset (#4618, ALP-810).
 *
 * One rule for the Full Admin route, its button and the operator command
 * (`INV-SSOT`): the club-wide two-factor module is on, or officer sign-in is
 * switched on. Owner decision, 30 Nov 2026 (#4620): the module alone makes
 * every member enrol, so a member who loses their only factor needs the way
 * back before the officer switch is flipped. With both off, nobody is made to
 * hold a factor and the reset stays unavailable.
 *
 * Pure, so the client button can import it. The caller reads the module.
 */

import { OFFICER_SIGN_IN_ENFORCED } from "@/lib/officer-sign-in-switch";

export function factorResetAvailable(
  twoFactorModuleOn: boolean | null | undefined,
): boolean {
  return OFFICER_SIGN_IN_ENFORCED || twoFactorModuleOn === true;
}
