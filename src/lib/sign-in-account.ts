/**
 * The account gate, session user and last-login stamp shared by the password,
 * magic-link and passkey providers (INV-SSOT). A passkey refuses a kiosk
 * account; a password does not, because the lodge kiosk signs in with one.
 * A password sign-in is also allowed while a password change is forced: that
 * page needs the session. Magic-link and passkey refuse it.
 */

import { isDeletedAccountRecord } from "@/lib/deleted-account";
import logger from "@/lib/logger";
import {
  isKioskSessionMember,
  type AccountClassificationInput,
  type AppRole,
} from "@/lib/member-roles";
import { prisma } from "@/lib/prisma";
import { isPrismaRecordNotFoundError } from "@/lib/prisma-errors";

export type SignInAccountRefusal =
  | "rejected"
  | "EMAIL_NOT_VERIFIED"
  | "PASSWORD_CHANGE_REQUIRED";

export type SignInAccountMember = AccountClassificationInput & {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  active: boolean;
  canLogin: boolean | null | undefined;
  deletedAt?: Date | null;
  emailVerified: boolean;
  forcePasswordChange: boolean;
  twoFactorEnabled: boolean;
  twoFactorMethod: "TOTP" | "EMAIL" | null;
};

export function signInAccountRefusal(
  member: SignInAccountMember | null,
  options: { refuseKiosk: boolean },
): SignInAccountRefusal | null {
  if (
    !member ||
    !member.active ||
    member.canLogin !== true ||
    isDeletedAccountRecord(member)
  ) {
    return "rejected";
  }
  if (options.refuseKiosk && isKioskSessionMember(member)) return "rejected";
  if (!member.emailVerified) return "EMAIL_NOT_VERIFIED";
  if (member.forcePasswordChange) return "PASSWORD_CHANGE_REQUIRED";
  return null;
}

export function toSessionUser(
  member: SignInAccountMember,
  extras?: { passkeyCredentialId?: string },
) {
  return {
    id: member.id,
    email: member.email,
    name: `${member.firstName} ${member.lastName}`,
    role: member.role as AppRole,
    forcePasswordChange: member.forcePasswordChange,
    isEmailVerified: member.emailVerified,
    twoFactorEnabled: member.twoFactorEnabled,
    twoFactorMethod: member.twoFactorMethod,
    ...(extras?.passkeyCredentialId
      ? { passkeyCredentialId: extras.passkeyCredentialId }
      : {}),
  };
}

/**
 * Stamp lastLoginAt. False only when the member row is already gone (P2025):
 * that id must not receive a session. Any other failure is warned and ignored.
 */
export async function stampLastLogin(memberId: string): Promise<boolean> {
  try {
    await prisma.member.update({
      where: { id: memberId },
      data: { lastLoginAt: new Date() },
    });
    return true;
  } catch (error) {
    if (isPrismaRecordNotFoundError(error)) return false;
    logger.warn(
      { err: error, memberId },
      "Failed to update member last login timestamp",
    );
    return true;
  }
}
