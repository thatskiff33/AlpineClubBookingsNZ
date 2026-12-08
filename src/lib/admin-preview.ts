/**
 * View-only role preview for a Full Admin (epic #4468, C15 #4812).
 *
 * The cookie names a role and the moment the preview started. Honouring it
 * never widens the Full Admin who set it, and it never authorises a write.
 * While admin hubs are off this module returns before it reads a cookie or
 * the database, so the control does not exist yet.
 *
 * Guards call `readHonouredAdminPreview`. Nothing else reads the cookie.
 */
import { cache } from "react";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";

import {
  accessRoleAssignmentRowsFromTokens,
  buildAccessRoleOptions,
  loadAccessRoleDefinitions,
  MEMBER_PRIVILEGE_CHECK_SELECT,
  type AccessRoleDefinitionRecord,
} from "@/lib/access-role-definitions";
import { ADMIN_HUBS_LIVE } from "@/lib/admin-hubs/release";
import {
  getAdminPermissionMatrix,
  hasAnyAdminAreaFromMatrix,
  intersectAdminPermissionMatrices,
  type AdminPermissionInput,
  type AdminPermissionMatrix,
} from "@/lib/admin-permissions";
import { isFullAdmin } from "@/lib/access-roles";
import { prisma } from "@/lib/prisma";

/**
 * Whether preview is switched on: it ships with admin hubs. Callers read the
 * switch here, so the hub registry gains one reviewed importer, not one per
 * preview surface.
 */
export const ADMIN_PREVIEW_LIVE = ADMIN_HUBS_LIVE;

/** Cookie name. HttpOnly, SameSite=Strict, Path=/, two hours. */
export const ADMIN_PREVIEW_ROLE_COOKIE = "admin-preview-role";

/** How long a preview stays honoured, in seconds. Age at this boundary is refused. */
export const ADMIN_PREVIEW_MAX_AGE_SECONDS = 7200;

const ADMIN_PREVIEW_MAX_AGE_MS = ADMIN_PREVIEW_MAX_AGE_SECONDS * 1000;

/** When a preview started at `startedAtMs` stops being honoured. */
export function previewEndsAt(startedAtMs: number): Date {
  return new Date(startedAtMs + ADMIN_PREVIEW_MAX_AGE_MS);
}

export const PREVIEW_VIEW_ONLY_MESSAGE = "Preview is view only";

export type AdminPreviewOption = {
  readonly token: string;
  readonly label: string;
};

export type HonouredAdminPreview = {
  readonly token: string;
  readonly label: string;
  readonly matrix: AdminPermissionMatrix;
  readonly subject: {
    readonly canLogin: true;
    readonly accessRoles: ReturnType<typeof accessRoleAssignmentRowsFromTokens>;
  };
  readonly startedAt: Date;
  readonly endsAt: Date;
};

/** The permission input guards and pages should use for this preview. */
export function previewPermissionInput(
  preview: HonouredAdminPreview,
): AdminPermissionInput {
  return {
    canLogin: true,
    accessRoles: preview.subject.accessRoles,
    adminPermissionMatrix: preview.matrix,
  };
}

type CookieVerdict =
  | { readonly ok: false }
  | { readonly ok: true; readonly startedAtMs: number; readonly token: string };

/**
 * Whether the cookie can still name a preview at `now`. Absent, malformed,
 * in the future, or at least two hours old is not a preview. `now` is a
 * `Date` the caller already took; this does not read the clock.
 */
export function judgePreviewCookie(
  cookie: string | null | undefined,
  now: Date,
): CookieVerdict {
  if (!cookie) return { ok: false };
  const dot = cookie.indexOf(".");
  if (dot <= 0 || dot === cookie.length - 1) return { ok: false };
  const startedText = cookie.slice(0, dot);
  const token = cookie.slice(dot + 1);
  if (!/^\d+$/.test(startedText)) return { ok: false };
  const startedAtMs = Number(startedText);
  if (!Number.isFinite(startedAtMs)) return { ok: false };
  const nowMs = now.getTime();
  if (startedAtMs > nowMs) return { ok: false };
  if (nowMs - startedAtMs >= ADMIN_PREVIEW_MAX_AGE_MS) return { ok: false };
  return { ok: true, startedAtMs, token };
}

function previewableRoles(
  definitions: readonly AccessRoleDefinitionRecord[],
) {
  return buildAccessRoleOptions(definitions).filter((option) => {
    if (option.token === "ADMIN") return false;
    return hasAnyAdminAreaFromMatrix(option.permissions);
  });
}

/** Roles a Full Admin may preview, in the member editor's order. */
export function adminPreviewOptions(
  definitions: readonly AccessRoleDefinitionRecord[],
): AdminPreviewOption[] {
  return previewableRoles(definitions).map((option) => ({
    token: option.token,
    label: option.label,
  }));
}

/**
 * The pure honour decision. A preview exists only when hubs are on, the
 * cookie is still in date, the actor is a Full Admin, and the token is a
 * current role other than Full Admin with at least one admin area. The
 * matrix is that role clamped to the actor, so the preview cannot grant
 * more than the person previewing already has.
 */
export function decideHonouredAdminPreview(input: {
  hubsLive: boolean;
  cookie: string | null | undefined;
  now: Date;
  actorIsFullAdmin: boolean;
  actorMatrix: AdminPermissionMatrix;
  definitions: readonly AccessRoleDefinitionRecord[];
}): HonouredAdminPreview | null {
  if (!input.hubsLive) return null;
  const judged = judgePreviewCookie(input.cookie, input.now);
  if (!judged.ok) return null;
  if (!input.actorIsFullAdmin) return null;

  const option = previewableRoles(input.definitions).find(
    (candidate) => candidate.token === judged.token,
  );
  if (!option) return null;

  const accessRoles = accessRoleAssignmentRowsFromTokens(
    [judged.token],
    input.definitions,
  );
  if (accessRoles.length !== 1) return null;

  const subject = { canLogin: true as const, accessRoles };
  const subjectMatrix = getAdminPermissionMatrix(subject);
  if (!hasAnyAdminAreaFromMatrix(subjectMatrix)) return null;
  const matrix = intersectAdminPermissionMatrices(input.actorMatrix, subjectMatrix);
  if (!hasAnyAdminAreaFromMatrix(matrix)) return null;

  return {
    token: option.token,
    label: option.label,
    matrix,
    subject,
    startedAt: new Date(judged.startedAtMs),
    endsAt: previewEndsAt(judged.startedAtMs),
  };
}

/**
 * The one reader. Hubs off returns before the cookie jar. No cookie returns
 * before the database. A stale or malformed cookie returns before the member
 * is read. Anyone who is not a Full Admin on a fresh read gets nothing.
 */
export const readHonouredAdminPreview = cache(
  async (memberId: string): Promise<HonouredAdminPreview | null> => {
    if (!ADMIN_HUBS_LIVE) return null;

    const raw = (await cookies()).get(ADMIN_PREVIEW_ROLE_COOKIE)?.value;
    if (!raw) return null;

    const now = new Date();
    if (!judgePreviewCookie(raw, now).ok) return null;

    const member = await prisma.member.findUnique({
      where: { id: memberId },
      select: MEMBER_PRIVILEGE_CHECK_SELECT,
    });
    if (!member || !isFullAdmin(member)) return null;

    const definitions = await loadAccessRoleDefinitions(prisma);
    return decideHonouredAdminPreview({
      hubsLive: true,
      cookie: raw,
      now,
      actorIsFullAdmin: true,
      actorMatrix: getAdminPermissionMatrix(member),
      definitions,
    });
  },
);

/** The same list the start route accepts. Empty while hubs are off, before the database. */
export async function loadAdminPreviewOptions(): Promise<AdminPreviewOption[]> {
  if (!ADMIN_HUBS_LIVE) return [];
  const definitions = await loadAccessRoleDefinitions(prisma);
  return adminPreviewOptions(definitions);
}

/** The 403 a preview returns for a change. */
export function previewViewOnlyResponse(): NextResponse {
  return NextResponse.json(
    { error: PREVIEW_VIEW_ONLY_MESSAGE },
    { status: 403 },
  );
}

/**
 * Refuse a write that does not go through `requireAdmin` or the finance API
 * guard. Null when nothing is being previewed, including while hubs are off.
 * Routes call this through `admin-preview-refusal.ts`, which does not load
 * this module until hubs are on.
 */
export async function refuseWhilePreviewing(
  memberId: string,
): Promise<NextResponse | null> {
  const preview = await readHonouredAdminPreview(memberId);
  if (!preview) return null;
  return previewViewOnlyResponse();
}

/** Cookie attributes. The Secure flag is this module's only `NODE_ENV` read. */
export function adminPreviewCookieOptions(maxAge: number) {
  return {
    httpOnly: true as const,
    sameSite: "strict" as const,
    path: "/",
    secure: process.env.NODE_ENV === "production",
    maxAge,
  };
}

export function applyAdminPreviewCookie(
  response: NextResponse,
  value: string,
  maxAge: number,
): void {
  response.cookies.set(
    ADMIN_PREVIEW_ROLE_COOKIE,
    value,
    adminPreviewCookieOptions(maxAge),
  );
}

/**
 * Set or clear the cookie on a response that may be a plain `Response`,
 * which is what Auth.js returns from sign-out. A `NextResponse` is updated
 * in place; anything else is copied with the cookie header added.
 */
export function responseWithAdminPreviewCookie(
  response: Response,
  value: string,
  maxAge: number,
): Response {
  if (response instanceof NextResponse) {
    applyAdminPreviewCookie(response, value, maxAge);
    return response;
  }
  const headers = new Headers(response.headers);
  const probe = NextResponse.json(null);
  applyAdminPreviewCookie(probe, value, maxAge);
  const [serialized] = probe.headers.getSetCookie();
  if (serialized) headers.append("set-cookie", serialized);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
