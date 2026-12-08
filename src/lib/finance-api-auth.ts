import { headers } from "next/headers";
import { NextResponse } from "next/server";
import { auth } from "@/lib/auth";
import {
  hasFinanceManagerAccess,
  hasFinanceViewerAccess,
  isPreviewBlockedWrite,
  type AdminPermissionInput,
} from "@/lib/admin-permissions";
import {
  previewViewOnlyResponse,
  readHonouredAdminPreview,
} from "@/lib/admin-preview";
import {
  loadFinanceAccessMember,
  type FinanceAccessMember,
} from "@/lib/finance-auth";
import {
  REQUEST_METHOD_HEADER,
  REQUEST_PATH_HEADER,
} from "@/lib/internal-return-path";
import { factorGateRedirect } from "@/lib/two-factor-gate";

type FinanceApiAuthSuccess = {
  ok: true;
  /** The signed-in member. A preview does not replace this identity. */
  member: FinanceAccessMember;
  /**
   * The input the guard applied. During a preview this is the previewed
   * role; otherwise it is the member.
   */
  effective: AdminPermissionInput;
};

type FinanceApiAuthFailure = {
  ok: false;
  response: NextResponse;
};

export type FinanceApiAuthResult =
  | FinanceApiAuthSuccess
  | FinanceApiAuthFailure;

async function trustedFinanceTarget(): Promise<{
  method: string | null;
  pathname: string | null;
}> {
  try {
    const requestHeaders = await headers();
    return {
      method: requestHeaders.get(REQUEST_METHOD_HEADER),
      pathname: requestHeaders.get(REQUEST_PATH_HEADER),
    };
  } catch {
    return { method: null, pathname: null };
  }
}

async function requireFinanceApiAccess(input: {
  hasRequiredAccess: (member: AdminPermissionInput) => boolean;
  missingAccessMessage: string;
}): Promise<FinanceApiAuthResult> {
  const session = await auth();

  if (!session?.user) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorised" }, { status: 401 }),
    };
  }

  const member = await loadFinanceAccessMember(session.user.id);

  if (!member) {
    return {
      ok: false,
      response: NextResponse.json({ error: "Unauthorised" }, { status: 401 }),
    };
  }

  if (!member.active) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Account is deactivated" },
        { status: 403 }
      ),
    };
  }

  if (member.forcePasswordChange) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Password change required" },
        { status: 403 }
      ),
    };
  }

  // No path: no finance route is on the officer enrolment allowlist.
  if (factorGateRedirect({ sessionUser: session.user, member })) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: "Two-factor verification required" },
        { status: 403 },
      ),
    };
  }

  if (!input.hasRequiredAccess(member)) {
    return {
      ok: false,
      response: NextResponse.json(
        { error: input.missingAccessMessage },
        { status: 403 }
      ),
    };
  }

  const preview = await readHonouredAdminPreview(member.id);
  const effective: AdminPermissionInput = preview
    ? {
        canLogin: true,
        accessRoles: preview.subject.accessRoles,
        adminPermissionMatrix: preview.matrix,
      }
    : member;
  if (preview) {
    const target = await trustedFinanceTarget();
    if (
      !target.method ||
      !target.pathname ||
      isPreviewBlockedWrite(target.method, target.pathname)
    ) {
      return { ok: false, response: previewViewOnlyResponse() };
    }
    if (!input.hasRequiredAccess(effective)) {
      return {
        ok: false,
        response: NextResponse.json(
          { error: input.missingAccessMessage },
          { status: 403 },
        ),
      };
    }
  }

  return {
    ok: true,
    member,
    effective,
  };
}

export async function requireFinanceViewerApiAccess(): Promise<FinanceApiAuthResult> {
  return requireFinanceApiAccess({
    hasRequiredAccess: (member) =>
      hasFinanceViewerAccess(member),
    missingAccessMessage: "Finance viewer access required",
  });
}

export async function requireFinanceManagerApiAccess(): Promise<FinanceApiAuthResult> {
  return requireFinanceApiAccess({
    hasRequiredAccess: (member) =>
      hasFinanceManagerAccess(member),
    missingAccessMessage: "Finance manager access required",
  });
}
