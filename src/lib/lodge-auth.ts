import type { PrismaClient } from "@prisma/client";
import { NextResponse } from "next/server";
import { auth } from "./auth";
import {
  getKioskAccessTier,
  type KioskTier,
} from "./kiosk-access";
import { addDaysDateOnly, isDateOnlyString, parseDateOnly } from "./date-only";
import { clubTodayDateOnlyInstant } from "@/lib/club-time/server";
import { hutLeaderAccessWindowCoversDayWhere } from "@/lib/hut-leader-access-window";
import { LODGE_VISIBLE_BOOKING_STATUSES } from "./lodge-date-scoping";
import { getActiveLodgePinSessionForRequest } from "./lodge-pin-session";
import { getDefaultLodgeId } from "./lodges";
import {
  AmbiguousKioskLodgeError,
  getStaffLodgeBinding,
  KioskLodgeUnresolvedError,
} from "./lodge-access";
import { requireActiveSessionUser } from "./session-guards";
import {
  isPreviewHonoured,
  PREVIEW_VIEW_ONLY_MESSAGE,
} from "./admin-preview-refusal";
import { hasAdminAccess, hasLodgeAccess } from "@/lib/access-roles";
import { isPreviewBlockedWrite } from "@/lib/admin-permissions";
import { MEMBER_PRIVILEGE_CHECK_SELECT } from "@/lib/access-role-definitions";
import { prisma } from "@/lib/prisma";

interface CheckLodgeAuthOptions {
  request?: Request;
  /**
   * Whether this route may serve an admin's per-account kiosk preview
   * (`?previewAccount=<memberId>`). Preview is READ-ONLY: only GET routes opt
   * in. Any route that leaves this false rejects a preview request with a 403
   * — so every mutation route (and any read route not yet considered) is
   * default-denied, and the preview flag can never authorise a write (issue #23).
   */
  allowPreview?: boolean;
}

/**
 * Details of an active kiosk preview: a full admin is viewing the kiosk exactly
 * as a specific kiosk (LODGE) account would see it. `actorMemberId` is the admin
 * driving the preview (for any incidental audit); `targetMemberId`/`targetEmail`
 * identify the previewed kiosk account.
 */
export interface KioskPreviewContext {
  actorMemberId: string;
  targetMemberId: string;
  targetEmail: string;
}

/**
 * Reads the `previewAccount` query parameter from a kiosk request, if any.
 * Returns null when there is no request or no parameter.
 */
function readPreviewAccountId(request: Request | undefined): string | null {
  if (!request) return null;
  try {
    const value = new URL(request.url).searchParams.get("previewAccount");
    return value && value.trim().length > 0 ? value : null;
  } catch {
    return null;
  }
}

/** A read the preview may make: the same method rule `requireAdmin` applies. */
function isSafeLodgeRead(request: Request | undefined): boolean {
  if (!request) return false;
  try {
    return !isPreviewBlockedWrite(request.method, new URL(request.url).pathname);
  } catch {
    return false;
  }
}

export function getLodgeAuthActorMemberId(authResult: {
  tier: KioskTier;
  session?: { user?: { id?: string } } | null;
  pinSession?: { memberId: string } | null;
}) {
  if (authResult.tier === "hut-leader" && authResult.pinSession) {
    return authResult.pinSession.memberId;
  }

  return authResult.session?.user?.id ?? null;
}

/**
 * Shared auth check for lodge API endpoints.
 * Allows ADMIN, LODGE, USER with kiosk access, or a valid hut leader PIN
 * session attached to an authenticated lodge/admin account.
 */
export async function checkLodgeAuth(
  dateStr?: string,
  options: CheckLodgeAuthOptions = {}
) {
  const session = await auth();

  if (dateStr && !isDateOnlyString(dateStr)) {
    return {
      session,
      tier: "none" as KioskTier,
      error: "Invalid date format" as const,
      status: 400 as const,
    };
  }

  const date = dateStr
    ? parseDateOnly(dateStr)
    : await clubTodayDateOnlyInstant();

  if (!session?.user) {
    return {
      session: null,
      tier: "none" as KioskTier,
      error: "Unauthorised" as const,
      status: 401 as const,
    };
  }

  const inactiveResponse = await requireActiveSessionUser(session.user.id);
  if (inactiveResponse) {
    return {
      session: null,
      tier: "none" as KioskTier,
      error: "Account is deactivated" as const,
      status: 403 as const,
    };
  }

  const member = await prisma.member.findUnique({
    where: { id: session.user.id },
    // `canLogin` with the rows (#3603), so the admin and lodge tiers below
    // resolve nothing for a login-disabled member.
    select: { id: true, ...MEMBER_PRIVILEGE_CHECK_SELECT },
  });

  if (!member) {
    return {
      session: null,
      tier: "none" as KioskTier,
      error: "Forbidden" as const,
      status: 403 as const,
    };
  }

  // An admin role preview (#4812) is view only, and so is the kiosk under
  // it: a Full Admin reaches the "admin" tier below, so every kiosk write is
  // refused here rather than in each route. No request means the method is
  // unknown, which fails closed.
  if (!isSafeLodgeRead(options.request) && (await isPreviewHonoured(member.id))) {
    return {
      session: null,
      tier: "none" as KioskTier,
      error: PREVIEW_VIEW_ONLY_MESSAGE,
      status: 403 as const,
    };
  }

  // Per-account kiosk preview (issue #23): a full admin can view the kiosk
  // exactly as a specific kiosk account would, so a kiosk can be verified per
  // lodge before its device is deployed. The parameter is honoured ONLY for a
  // full admin; a non-admin carrying it falls through to normal kiosk auth.
  const previewAccountId = readPreviewAccountId(options.request);
  if (previewAccountId && hasAdminAccess(member)) {
    // Read-only by construction: only GET routes pass allowPreview, so any
    // mutation route (or a read route not yet wired) denies preview here.
    if (!options.allowPreview) {
      return {
        session: null,
        tier: "none" as KioskTier,
        error: "Kiosk preview is read-only" as const,
        status: 403 as const,
      };
    }

    const target = await prisma.member.findUnique({
      where: { id: previewAccountId },
      select: { id: true, email: true, ...MEMBER_PRIVILEGE_CHECK_SELECT },
    });

    // Only a genuine kiosk (LODGE) account can be previewed — never an
    // arbitrary member, which would leak a non-kiosk view. A kiosk account
    // whose login is disabled cannot serve a kiosk, so it has no view to
    // preview either (#3603).
    if (!target || !hasLodgeAccess(target)) {
      return {
        session: null,
        tier: "none" as KioskTier,
        error: "Kiosk account not found" as const,
        status: 404 as const,
      };
    }

    // Resolve tier/lodge as the target account would — getKioskAccessTier gives
    // "lodge" for a kiosk account, and downstream resolveKioskLodgeId reads
    // authResult.member (now the target), so its bound/unbound/ambiguous lodge
    // resolution is exactly the physical kiosk's.
    const previewTier = await getKioskAccessTier(target, date);
    return {
      session,
      tier: previewTier,
      error: null,
      status: null,
      date,
      member: target,
      preview: {
        actorMemberId: member.id,
        targetMemberId: target.id,
        targetEmail: target.email,
      } satisfies KioskPreviewContext,
    };
  }

  if (options.request && hasLodgeAccess(member)) {
    const pinSession = await getActiveLodgePinSessionForRequest(
      options.request,
      date,
      session.user.id
    );

    if (pinSession) {
      return {
        session,
        tier: "hut-leader" as KioskTier,
        error: null,
        status: null,
        date,
        member,
        pinSession,
      };
    }
  }

  const tier = await getKioskAccessTier(member, date);

  if (tier !== "none") {
    // `date` is the day the tier was judged for. The own-account hut-leader arm
    // of `resolveKioskLodgeId` resolves the lodge from the assignment covering
    // THIS day, so the tier and the lodge can never come from two different
    // assignments (#3029 S1).
    return { session, tier, error: null, status: null, date, member };
  }

  return {
    session: null,
    tier: "none" as KioskTier,
    error: "Forbidden" as const,
    status: 403 as const,
  };
}

type ResolveLodgeDb = Pick<
  PrismaClient,
  "hutLeaderAssignment" | "lodge" | "booking" | "memberLodgeAccess"
>;

interface ResolveKioskLodgeIdAuthResult {
  tier: KioskTier;
  member?: { id: string } | null;
  pinSession?: { assignmentId: string; memberId: string } | null;
  /** The day `checkLodgeAuth` judged the tier for; absent means the club's today. */
  date?: Date;
}

/**
 * Resolve which lodge a kiosk request should be scoped to, given the
 * checkLodgeAuth() result for that request (phase 5 of
 * docs/multi-lodge/implementation-plan.md).
 *
 * - hut-leader: the PIN session's HutLeaderAssignment carries its own
 *   lodgeId. Signed in on their own account, the leader's lodge is the one
 *   whose assignment covers the day the tier was judged for (`date`) — its own
 *   nights first, then its departure day, then the day-before window (#3029
 *   N4, #3817); no such assignment, or two lodges on the same basis, is denied
 *   (#3029 S1).
 * - lodge / admin: a STAFF MemberLodgeAccess grant binds the kiosk account
 *   to a lodge; no grant falls back to the default lodge. Admin kiosk
 *   devices may also be bound, so the same lookup applies. A grant at more
 *   than one lodge is ambiguous and throws AmbiguousKioskLodgeError (deny)
 *   rather than serving the default lodge's data on the wrong property.
 * - staying-guest: resolved from the member's active booking for "today"
 *   (the same query shape as getKioskAccessTier's staying-guest branch),
 *   using the booking's lodgeId, defaulting if null.
 * - none: callers must never reach here without a resolved tier.
 */
export async function resolveKioskLodgeId(
  authResult: ResolveKioskLodgeIdAuthResult,
  db: ResolveLodgeDb
): Promise<string> {
  switch (authResult.tier) {
    case "hut-leader": {
      const assignmentId = authResult.pinSession?.assignmentId;
      if (assignmentId) {
        const assignment = await db.hutLeaderAssignment.findUnique({
          where: { id: assignmentId },
          select: { lodgeId: true },
        });
        return assignment?.lodgeId ?? (await getDefaultLodgeId(db));
      }
      // A hut leader signed in with their own account (no PIN session) reaches
      // this tier through getKioskAccessTier, which asks whether ANY assignment
      // covers the REQUESTED day. The lodge therefore comes from the assignment
      // covering that same day — never from "today" and never from the default
      // lodge — or a leader of lodge B could open a date and be served lodge A's
      // guest list, including its dietary/allergy notes (#3029 S1). No covering
      // assignment, or covering assignments at two lodges, is refused.
      const memberId = authResult.member?.id;
      if (!memberId) {
        throw new Error(
          "resolveKioskLodgeId: hut-leader tier requires a member or pinSession"
        );
      }
      const day = authResult.date ?? (await clubTodayDateOnlyInstant());
      const covering = await db.hutLeaderAssignment.findMany({
        where: {
          memberId,
          ...hutLeaderAccessWindowCoversDayWhere(day),
        },
        orderBy: [{ lodgeId: "asc" }],
        select: { lodgeId: true, startDate: true, endDate: true },
      });
      // The tier window runs from the day BEFORE an assignment's first night to
      // the day AFTER its last (#3817), so on a changeover (lodge A's last night
      // the 10th, lodge B's first night the 11th) both windows hold the 10th and
      // the 11th. The basis is chosen in three tiers, the first non-empty one
      // winning (#3029 N4, extended by #3817):
      //   1. an assignment whose own nights include the day;
      //   2. one whose departure day it is (still at that lodge until midday);
      //   3. one whose day-before window it is.
      // Two lodges on the same basis are still ambiguous.
      const ownNight = covering.filter(
        (assignment) => assignment.startDate <= day && assignment.endDate >= day,
      );
      const departureDay = covering.filter((assignment) => assignment.endDate < day);
      const basis =
        ownNight.length > 0
          ? ownNight
          : departureDay.length > 0
            ? departureDay
            : covering;
      const lodges = [...new Set(basis.map((assignment) => assignment.lodgeId))];
      if (lodges.length > 1) {
        throw new AmbiguousKioskLodgeError(
          "You are hut leader at more than one lodge on this date — an admin must fix the assignments.",
        );
      }
      const own = lodges[0];
      if (!own) throw new KioskLodgeUnresolvedError();
      return own;
    }
    case "lodge":
    case "admin": {
      const memberId = authResult.member?.id;
      if (!memberId) {
        throw new Error(
          `resolveKioskLodgeId: ${authResult.tier} tier requires a resolved member`
        );
      }
      const binding = await getStaffLodgeBinding(db, memberId);
      if (binding.kind === "ambiguous") {
        // A kiosk account granted STAFF at more than one lodge cannot be
        // resolved to a single property: serving the default lodge would
        // leak the wrong lodge's guest list/roster on a shared screen (M5).
        throw new AmbiguousKioskLodgeError();
      }
      return binding.kind === "bound"
        ? binding.lodgeId
        : await getDefaultLodgeId(db);
    }
    case "staying-guest": {
      const memberId = authResult.member?.id;
      if (!memberId) {
        throw new Error(
          "resolveKioskLodgeId: staying-guest tier requires a resolved member"
        );
      }
      const today = await clubTodayDateOnlyInstant();
      const nextDay = addDaysDateOnly(today, 1);
      const booking = await db.booking.findFirst({
        where: {
          status: { in: [...LODGE_VISIBLE_BOOKING_STATUSES] },
          OR: [
            { memberId },
            {
              guests: {
                some: {
                  memberId,
                  stayStart: { lte: nextDay },
                  stayEnd: { gte: today },
                },
              },
            },
          ],
          checkIn: { lte: nextDay },
          checkOut: { gte: today },
        },
        select: { lodgeId: true },
      });
      // Defensive fallback: the tier was already granted by getKioskAccessTier
      // using this same query shape, so a booking should always be found.
      return booking?.lodgeId ?? (await getDefaultLodgeId(db));
    }
    case "none":
    default:
      throw new Error(
        `resolveKioskLodgeId: cannot resolve a lodge for tier "${authResult.tier}"`
      );
  }
}

/**
 * Maps a caught kiosk lodge-resolution error to an HTTP response, or null when
 * the caller should handle it (rethrow / fall through to its own 500). A kiosk
 * account granted STAFF at two or more lodges (a one-click admin
 * misconfiguration) makes resolveKioskLodgeId throw AmbiguousKioskLodgeError;
 * every kiosk route denies it with a clean 403 rather than a 500, so a
 * misconfigured account produces no Sentry noise on each kiosk request (M5).
 */
export function kioskLodgeAuthErrorResponse(
  error: unknown
): NextResponse | null {
  if (
    error instanceof AmbiguousKioskLodgeError ||
    error instanceof KioskLodgeUnresolvedError
  ) {
    return NextResponse.json(
      { error: error.message },
      { status: error.status }
    );
  }
  return null;
}
