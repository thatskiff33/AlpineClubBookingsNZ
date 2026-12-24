import { NextRequest, NextResponse } from "next/server"
import { parseJsonRequestBody } from "@/lib/api-json"
import { requireAdmin } from "@/lib/session-guards";
import { prisma } from "@/lib/prisma"
import { createAuditLog } from "@/lib/audit"
import { acquireLodgeCapacityLock } from "@/lib/capacity"
import { getDefaultLodgeId } from "@/lib/lodges"
import { choreUpdateBodySchema } from "@/lib/admin-lodge-schemas/chores-work-parties"
import { ADMIN_CHORE_CONNECTION_SHAPE } from "@/lib/connection-shapes/lodge-chores-work-parties"
import { ADMIN_LODGE_DONE_CONNECTION_SHAPE } from "@/lib/connection-shapes/lodge-hut-leaders"
import { connectionJson } from "@/lib/mcp-connection-request"
import logger from "@/lib/logger"
import {
  isPrismaForeignKeyConstraintError,
  isPrismaRecordNotFoundError,
} from "@/lib/prisma-errors"
import { transactionContendedResponse } from "@/lib/transaction-contended-response"

// The body schema lives in admin-lodge-schemas/chores-work-parties.ts so the
// AI app action `update_chore_template` offers the same fields (ALP-722).

const CHORE_ON_ROSTER_MESSAGE =
  "This chore is on a past or current roster, so it cannot be deleted. Deactivate it instead to keep it off new rosters."

function choreNotFoundResponse() {
  return NextResponse.json({ error: "Chore not found" }, { status: 404 })
}

/**
 * The answer to a chore write that threw. Only a chore that is really gone is a
 * 404: a busy lodge lock is the shared retryable 503, and any other fault is a
 * logged 500, because an AI app reads a 4xx as "nothing was changed" (ALP-1100).
 */
function choreWriteFaultResponse(error: unknown, choreId: string, verb: "update" | "delete") {
  if (isPrismaRecordNotFoundError(error)) return choreNotFoundResponse()
  const contended = transactionContendedResponse(error, `Chore template ${verb} contended for the lodge lock`, {
    context: { choreId },
  })
  if (contended) return contended
  logger.error({ err: error, choreId }, `Failed to ${verb} chore template`)
  return NextResponse.json({ error: `Failed to ${verb} chore` }, { status: 500 })
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdmin({
    permission: { area: "lodge", level: "edit" },
  });
  if (!guard.ok) return guard.response;
  const { id } = await params
  const jsonBody = await parseJsonRequestBody(req)
  if (!jsonBody.ok) return jsonBody.response
  const body = jsonBody.body
  const parsed = choreUpdateBodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Validation failed", details: parsed.error.flatten() },
      { status: 400 }
    )
  }

  const data = parsed.data
  if (
    data.recommendedPeopleMin !== undefined &&
    data.recommendedPeopleMax !== undefined &&
    data.recommendedPeopleMax < data.recommendedPeopleMin
  ) {
    return NextResponse.json(
      { error: "Max people must be >= min people" },
      { status: 400 }
    )
  }

  let result
  try {
    const lockTarget = await prisma.choreTemplate.findUnique({ where: { id } })
    if (!lockTarget) return choreNotFoundResponse()
    const effectiveLodgeId = lockTarget.lodgeId ?? (await getDefaultLodgeId(prisma))
    result = await prisma.$transaction(async (tx) => {
      // Save/Confirm/email all hold this lodge tier while validating active
      // templates. Serialize the template update with that read so an active
      // chore cannot be deactivated immediately after validation.
      await acquireLodgeCapacityLock(tx, effectiveLodgeId)
      const before = await tx.choreTemplate.findUnique({ where: { id } })
      if (!before) return null
      const chore = await tx.choreTemplate.update({ where: { id }, data })
      return { before, chore }
    })
  } catch (error) {
    return choreWriteFaultResponse(error, id, "update")
  }
  if (!result) return choreNotFoundResponse()
  const { before, chore } = result

  // Audit with the acting admin as actor so the bootstrap-import six-signal
  // probe (signal 6) detects hand-configured chore templates.
  await createAuditLog({
    action: "CHORE_TEMPLATE_UPDATED",
    memberId: guard.session.user.id,
    actorMemberId: guard.session.user.id,
    entityType: "ChoreTemplate",
    entityId: chore.id,
    category: "admin",
    severity: "important",
    outcome: "success",
    summary: "Chore template updated",
    metadata: {
      lodgeId: chore.lodgeId,
      changedFields: Object.keys(data),
      before: before
        ? {
            name: before.name,
            active: before.active,
            isEssential: before.isEssential,
          }
        : null,
      after: {
        name: chore.name,
        active: chore.active,
        isEssential: chore.isEssential,
      },
    },
  })

  return connectionJson(req, chore, ADMIN_CHORE_CONNECTION_SHAPE)
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const guard = await requireAdmin({
    permission: { area: "lodge", level: "edit" },
  });
  if (!guard.ok) return guard.response;
  const { id } = await params

  let before
  try {
    const lockTarget = await prisma.choreTemplate.findUnique({ where: { id } })
    if (!lockTarget) return choreNotFoundResponse()
    const effectiveLodgeId = lockTarget.lodgeId ?? (await getDefaultLodgeId(prisma))
    before = await prisma.$transaction(async (tx) => {
      await acquireLodgeCapacityLock(tx, effectiveLodgeId)
      const current = await tx.choreTemplate.findUnique({ where: { id } })
      if (!current) return null
      await tx.choreTemplate.delete({ where: { id } })
      return current
    })
  } catch (error) {
    // `ChoreAssignment.choreTemplate` is the only foreign key onto a chore, and
    // it is Restrict, so this refusal can only mean it is on a roster.
    if (isPrismaForeignKeyConstraintError(error)) {
      return NextResponse.json({ error: CHORE_ON_ROSTER_MESSAGE }, { status: 409 })
    }
    return choreWriteFaultResponse(error, id, "delete")
  }
  if (!before) return choreNotFoundResponse()

  await createAuditLog({
    action: "CHORE_TEMPLATE_DELETED",
    memberId: guard.session.user.id,
    actorMemberId: guard.session.user.id,
    entityType: "ChoreTemplate",
    entityId: id,
    category: "admin",
    severity: "important",
    outcome: "success",
    summary: "Chore template deleted",
    metadata: {
      lodgeId: before?.lodgeId ?? null,
      name: before?.name ?? null,
    },
  })

  return connectionJson(req, { success: true }, ADMIN_LODGE_DONE_CONNECTION_SHAPE)
}
