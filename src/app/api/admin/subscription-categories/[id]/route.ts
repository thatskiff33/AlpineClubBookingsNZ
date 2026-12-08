import { NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { Prisma } from "@prisma/client";
import { parseJsonRequestBody } from "@/lib/api-json";
import {
  buildStructuredAuditLogCreateArgs,
  getAuditRequestContext,
} from "@/lib/audit";
import { shallowChangedFields } from "@/lib/audit-changed-fields";
import {
  normalizeSubscriptionCategoryText,
  serializeSubscriptionCategory,
  subscriptionCategoryAuditActionForUpdate,
  subscriptionCategorySelect,
} from "@/lib/subscription-categories";
import { prisma } from "@/lib/prisma";
import { requireAdmin } from "@/lib/session-guards";
import { subscriptionCategoryPatchSchema } from "@/lib/admin-membership-api/config-structure";
import { connectionJson } from "@/lib/mcp-connection-request";
import {
  CONFIG_OK_CONNECTION_SHAPE,
  SUBSCRIPTION_CATEGORY_CONNECTION_SHAPE,
} from "@/lib/connection-shapes/membership-config";
import { routeIdParamsSchema } from "@/lib/route-id-params";

/**
 * PATCH|DELETE /api/admin/subscription-categories/[id]. Also the AI app
 * actions `update_subscription_category` and `delete_subscription_category`
 * (ALP-720).
 */

export async function PATCH(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdmin({
    permission: { area: "membership", level: "edit" },
  });
  if (!guard.ok) {
    return guard.response;
  }
  const session = guard.session;

  const parsedParams = routeIdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json(
      { error: "Invalid route parameters", details: parsedParams.error.flatten() },
      { status: 400 },
    );
  }

  const jsonBody = await parseJsonRequestBody(request, {
    error: "Invalid JSON",
  });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;

  const parsed = subscriptionCategoryPatchSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: "Invalid input", details: parsed.error.flatten() },
      { status: 400 },
    );
  }

  if (Object.keys(parsed.data).length === 0) {
    return NextResponse.json(
      { error: "At least one subscription category field is required" },
      { status: 400 },
    );
  }

  const existing = await prisma.subscriptionCategory.findUnique({
    where: { id: parsedParams.data.id },
    select: subscriptionCategorySelect,
  });
  if (!existing) {
    return NextResponse.json(
      { error: "Subscription category not found" },
      { status: 404 },
    );
  }

  // The built-in "Individual" sentinel's key/active state is routing-load-bearing
  // (see the schema comment on SubscriptionCategory) — name/description/sortOrder
  // may still be edited, but it can never be archived or renamed away from its
  // seeded identity's active state.
  if (existing.isBuiltIn && parsed.data.isActive === false) {
    return NextResponse.json(
      { error: "The built-in Individual category cannot be archived." },
      { status: 409 },
    );
  }

  const data: Prisma.SubscriptionCategoryUpdateInput = {};
  if (parsed.data.name !== undefined) {
    const name = parsed.data.name.trim();
    const duplicate = await prisma.subscriptionCategory.findFirst({
      where: {
        id: { not: existing.id },
        name: { equals: name, mode: "insensitive" },
      },
      select: { id: true, name: true },
    });
    if (duplicate) {
      return NextResponse.json(
        {
          error: `A subscription category named "${duplicate.name}" already exists.`,
        },
        { status: 409 },
      );
    }
    data.name = name;
  }
  if (parsed.data.description !== undefined) {
    data.description = normalizeSubscriptionCategoryText(parsed.data.description);
  }
  if (parsed.data.isActive !== undefined) {
    data.isActive = parsed.data.isActive;
  }
  if (parsed.data.sortOrder !== undefined) {
    data.sortOrder = parsed.data.sortOrder;
  }

  const auditAction = subscriptionCategoryAuditActionForUpdate(existing, parsed.data);
  const updated = await prisma.$transaction(async (tx) => {
    const subscriptionCategory = await tx.subscriptionCategory.update({
      where: { id: existing.id },
      data,
      select: subscriptionCategorySelect,
    });

    await tx.auditLog.create(
      buildStructuredAuditLogCreateArgs({
        action: auditAction.action,
        actor: { memberId: session.user.id },
        entity: { type: "SubscriptionCategory", id: existing.id },
        category: "admin",
        severity: "important",
        outcome: "success",
        summary: auditAction.summary,
        metadata: {
          changedFields: shallowChangedFields(existing, data as Record<string, unknown>),
          previousSubscriptionCategory: serializeSubscriptionCategory(existing),
          newSubscriptionCategory: serializeSubscriptionCategory(subscriptionCategory),
        },
        request: getAuditRequestContext(request),
      }),
    );

    return subscriptionCategory;
  });
  revalidatePath("/", "layout");

  return connectionJson(
    request,
    { subscriptionCategory: serializeSubscriptionCategory(updated) },
    SUBSCRIPTION_CATEGORY_CONNECTION_SHAPE,
  );
}

export async function DELETE(
  request: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const guard = await requireAdmin({
    permission: { area: "membership", level: "edit" },
  });
  if (!guard.ok) {
    return guard.response;
  }
  const session = guard.session;

  const parsedParams = routeIdParamsSchema.safeParse(await params);
  if (!parsedParams.success) {
    return NextResponse.json(
      { error: "Invalid route parameters", details: parsedParams.error.flatten() },
      { status: 400 },
    );
  }

  const existing = await prisma.subscriptionCategory.findUnique({
    where: { id: parsedParams.data.id },
    select: subscriptionCategorySelect,
  });
  if (!existing) {
    return NextResponse.json(
      { error: "Subscription category not found" },
      { status: 404 },
    );
  }

  if (existing.isBuiltIn) {
    return NextResponse.json(
      { error: "The built-in Individual category cannot be deleted" },
      { status: 409 },
    );
  }

  if ((existing._count?.assignments ?? 0) > 0) {
    return NextResponse.json(
      {
        error:
          "Subscription categories with member assignments cannot be deleted. Re-assign those members' subscription category first, or archive it instead.",
      },
      { status: 409 },
    );
  }

  if ((existing._count?.fees ?? 0) > 0) {
    return NextResponse.json(
      { error: "Subscription categories with fee history cannot be deleted. Archive the category instead." },
      { status: 409 },
    );
  }

  await prisma.$transaction(async (tx) => {
    // #5476: the delete cascades away the category's Xero group mapping, which
    // takes that group out of the ones the app manages. Name it in the audit.
    const xeroGroup = await tx.xeroSubscriptionCategoryGroup.findUnique({
      where: { subscriptionCategoryId: existing.id },
      select: { groupId: true, groupName: true },
    });
    await tx.subscriptionCategory.delete({ where: { id: existing.id } });
    await tx.auditLog.create(
      buildStructuredAuditLogCreateArgs({
        action: "SUBSCRIPTION_CATEGORY_DELETED",
        actor: { memberId: session.user.id },
        entity: { type: "SubscriptionCategory", id: existing.id },
        category: "admin",
        severity: "important",
        outcome: "success",
        summary: "Subscription category deleted",
        metadata: {
          previousSubscriptionCategory: serializeSubscriptionCategory(existing),
          ...(xeroGroup ? { droppedXeroContactGroup: xeroGroup } : {}),
        },
        request: getAuditRequestContext(request),
      }),
    );
  });
  revalidatePath("/", "layout");

  return connectionJson(request, { ok: true }, CONFIG_OK_CONNECTION_SHAPE);
}
