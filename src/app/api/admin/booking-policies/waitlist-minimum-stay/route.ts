import type { WaitlistMinimumStayPolicy } from "@prisma/client";
import { NextRequest, NextResponse } from "next/server";

import {
  adminPolicyLodgeQuerySchema,
  waitlistMinimumStayBodySchema,
} from "@/lib/admin-bookings-schemas/setup";
import { parseJsonRequestBody } from "@/lib/api-json";
import { logAudit } from "@/lib/audit";
import {
  ADMIN_WAITLIST_MINIMUM_STAY_CONNECTION_SHAPE,
  type WaitlistMinimumStayAnswer,
} from "@/lib/connection-shapes/bookings-setup";
import { connectionJson } from "@/lib/mcp-connection-request";
import { lockMinimumStayPolicySet } from "@/lib/minimum-stay-policy-set";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session-guards";
import {
  CLUB_WAITLIST_MINIMUM_STAY_NEEDS_ANSWER_MESSAGE,
  INACTIVE_WAITLIST_MINIMUM_STAY_LODGE_MESSAGE,
  STALE_WAITLIST_MINIMUM_STAY_POLICY_MESSAGE,
  resolveWaitlistMinimumStayBasis,
  waitlistMinimumStayPolicyWhere,
  waitlistMinimumStayScopeKey,
} from "@/lib/waitlist-minimum-stay-policy";

/**
 * Which nights the minimum stay counts when the waitlist offers somebody whose
 * first night has passed (`INV-CAP-044`). One row per scope, like the hosting
 * policy beside it: `?lodgeId=` selects the club's row or one lodge's, and a
 * scope with no row answers with what it follows, `configured: false`.
 *
 * Saving the answer a scope already gives by having no row stores and logs
 * nothing: there is no decision there that a row would add.
 */

class StalePolicyError extends Error {}
class InactivePolicyLodgeError extends Error {}

/** The stored rows that answer for a scope, as the card and an AI app read them. */
async function scopeAnswer(
  lodgeId: string | null,
): Promise<WaitlistMinimumStayAnswer> {
  const rows = await prisma.waitlistMinimumStayPolicy.findMany({
    where: waitlistMinimumStayPolicyWhere(lodgeId),
  });
  const scopeKey = waitlistMinimumStayScopeKey(lodgeId);
  const own = rows.find((row) => row.scopeKey === scopeKey);
  const club = resolveWaitlistMinimumStayBasis(rows, null);
  return {
    scopeKey,
    lodgeId,
    // Null only on a lodge: it follows the club.
    basis: own ? own.basis : lodgeId ? null : club.basis,
    version: own?.version ?? 0,
    configured: own !== undefined,
    clubBasis: club.basis,
    effective: resolveWaitlistMinimumStayBasis(rows, lodgeId),
  };
}

export async function GET(request: NextRequest) {
  const guard = await requireAdmin({
    permission: { area: "bookings", level: "view" },
  });
  if (!guard.ok) return guard.response;

  // A string or nothing always parses; the 400 is only a backstop.
  const query = adminPolicyLodgeQuerySchema.safeParse({
    lodgeId: request.nextUrl.searchParams.get("lodgeId") ?? undefined,
  });
  if (!query.success) {
    return NextResponse.json({ error: query.error.issues[0]?.message }, { status: 400 });
  }

  return connectionJson(
    request,
    await scopeAnswer(query.data.lodgeId ?? null),
    ADMIN_WAITLIST_MINIMUM_STAY_CONNECTION_SHAPE,
  );
}

export async function PUT(request: NextRequest) {
  const guard = await requireAdmin({
    permission: { area: "bookings", level: "edit" },
  });
  if (!guard.ok) return guard.response;
  const session = guard.session;

  const jsonBody = await parseJsonRequestBody(request);
  if (!jsonBody.ok) return jsonBody.response;
  const parsedBody = waitlistMinimumStayBodySchema.safeParse(jsonBody.body);
  if (!parsedBody.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsedBody.error.issues },
      { status: 400 },
    );
  }
  const { basis, version } = parsedBody.data;
  const lodgeId = parsedBody.data.lodgeId ?? null;
  if (lodgeId === null && basis === null) {
    return NextResponse.json(
      { error: CLUB_WAITLIST_MINIMUM_STAY_NEEDS_ANSWER_MESSAGE },
      { status: 400 },
    );
  }
  const scopeKey = waitlistMinimumStayScopeKey(lodgeId);

  try {
    const written = await prisma.$transaction<WaitlistMinimumStayPolicy | null>(
      async (tx) => {
        // The minimum-stay set's key, before the first read: this is one more
        // small policy the same screen and the same import category write.
        await lockMinimumStayPolicySet(tx);

        if (lodgeId) {
          const lodge = await tx.lodge.findUnique({
            where: { id: lodgeId },
            select: { active: true },
          });
          if (!lodge?.active) throw new InactivePolicyLodgeError();
        }

        const existing = await tx.waitlistMinimumStayPolicy.findUnique({
          where: { scopeKey },
        });

        if (!existing) {
          // The editor carried a version, so the row it was editing has since
          // been removed (a configuration import can do that).
          if (version !== undefined) throw new StalePolicyError();
          const unsetBasis = lodgeId
            ? null
            : resolveWaitlistMinimumStayBasis([], null).basis;
          if (basis === unsetBasis) return null;
          return tx.waitlistMinimumStayPolicy.create({
            data: { scopeKey, lodgeId, basis, version: 1 },
          });
        }

        if (version !== existing.version) throw new StalePolicyError();
        if (basis === existing.basis) return null;

        const updated = await tx.waitlistMinimumStayPolicy.updateMany({
          where: { scopeKey, version: existing.version },
          data: { basis, version: existing.version + 1 },
        });
        if (updated.count !== 1) throw new StalePolicyError();
        return { ...existing, basis, version: existing.version + 1 };
      },
    );

    // Null: nothing was stored, so the log must not name anybody (#2143).
    if (written) {
      logAudit({
        action: "waitlist-minimum-stay-policy.update",
        category: "booking",
        memberId: session.user.id,
        targetId: written.id,
        entityType: "WaitlistMinimumStayPolicy",
        entityId: written.id,
        details: JSON.stringify({
          scopeKey,
          lodgeId,
          basis: written.basis,
          version: written.version,
        }),
      });
    }

    return connectionJson(
      request,
      await scopeAnswer(lodgeId),
      ADMIN_WAITLIST_MINIMUM_STAY_CONNECTION_SHAPE,
    );
  } catch (error) {
    if (error instanceof StalePolicyError) {
      return NextResponse.json(
        {
          error: STALE_WAITLIST_MINIMUM_STAY_POLICY_MESSAGE,
          code: "POLICY_VERSION_CONFLICT",
        },
        { status: 409 },
      );
    }
    if (error instanceof InactivePolicyLodgeError) {
      return NextResponse.json(
        { error: INACTIVE_WAITLIST_MINIMUM_STAY_LODGE_MESSAGE },
        { status: 400 },
      );
    }
    return NextResponse.json(
      { error: "Failed to save the waitlist setting" },
      { status: 500 },
    );
  }
}
