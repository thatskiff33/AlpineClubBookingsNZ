/**
 * Officer edits to the subscription-category grouping axis (#5476,
 * INV-INT-050): map a category to an existing Xero group, or clear its
 * mapping. Neither touches Xero: members move on their next sync or the bulk
 * re-sync. One Xero group serves one axis, so a group a type or age rule
 * names is refused here and the rule routes refuse the reverse. A group the
 * contact-group cache does not list as ACTIVE is refused too: mapping a group
 * deleted in Xero would make every sync of its members fail on the add.
 */

import { logAudit } from "@/lib/audit";
import { prisma } from "@/lib/prisma";

export const RULE_GROUP_IS_CATEGORY_GROUP =
  "That Xero group is already used for a subscription category. Choose a different group, or clear the category's group first.";
const CATEGORY_GROUP_NOT_IN_XERO =
  "That Xero group is not in the club's Xero group list. Refresh from Xero, then choose a group Xero still has.";
const CATEGORY_GROUP_IS_RULE_GROUP =
  "That Xero group is already used by a membership type or age rule. Choose a different group, or remove the rule first.";

/** Whether any subscription category is mapped to this Xero group. */
export async function xeroGroupServesCategories(groupId: string): Promise<boolean> {
  return Boolean(
    await prisma.xeroSubscriptionCategoryGroup.findFirst({ where: { groupId }, select: { id: true } }),
  );
}

export type XeroCategoryGroupEdit =
  | { action: "set-category-group"; subscriptionCategoryId: string; groupId: string; groupName?: string | null }
  | { action: "clear-category-group"; subscriptionCategoryId: string };

export type XeroCategoryGroupEditOutcome =
  | { ok: true }
  | { ok: false; status: 404 | 409; error: string };

/** Apply one mapping edit and audit it. Clearing a missing mapping is a quiet no-op. */
export async function saveXeroCategoryGroup(
  edit: XeroCategoryGroupEdit,
  actorMemberId: string,
): Promise<XeroCategoryGroupEditOutcome> {
  if (edit.action === "clear-category-group") {
    // Clearing changes no Xero contact. The group stops being one the app
    // manages, so no later sync removes anyone from it either; members stay
    // in it until the club tidies it in Xero.
    const { count } = await prisma.xeroSubscriptionCategoryGroup.deleteMany({
      where: { subscriptionCategoryId: edit.subscriptionCategoryId },
    });
    if (count > 0) {
      await logAudit({
        action: "XERO_CATEGORY_GROUP_CLEARED",
        category: "xero",
        memberId: actorMemberId,
        entityType: "SubscriptionCategory",
        entityId: edit.subscriptionCategoryId,
        details: JSON.stringify({ subscriptionCategoryId: edit.subscriptionCategoryId }),
      });
    }
    return { ok: true };
  }

  const category = await prisma.subscriptionCategory.findUnique({
    where: { id: edit.subscriptionCategoryId },
    select: { id: true },
  });
  if (!category) return { ok: false, status: 404, error: "Subscription category not found." };
  const groupId = edit.groupId.trim();
  const ruleUsesGroup = await prisma.xeroContactGroupRule.findFirst({
    where: { groupId },
    select: { id: true },
  });
  if (ruleUsesGroup) return { ok: false, status: 409, error: CATEGORY_GROUP_IS_RULE_GROUP };
  // Only a group Xero still has, as the last cache refresh saw it; its cached
  // name wins over the name the client sent.
  const cachedGroup = await prisma.xeroContactGroupCache.findFirst({
    where: { contactGroupId: groupId, status: "ACTIVE" },
    select: { name: true },
  });
  if (!cachedGroup) return { ok: false, status: 409, error: CATEGORY_GROUP_NOT_IN_XERO };
  const groupName = cachedGroup.name.trim() || edit.groupName?.trim() || null;
  const previous = await prisma.xeroSubscriptionCategoryGroup.findUnique({
    where: { subscriptionCategoryId: category.id },
    select: { groupId: true },
  });
  await prisma.xeroSubscriptionCategoryGroup.upsert({
    where: { subscriptionCategoryId: category.id },
    create: { subscriptionCategoryId: category.id, groupId, groupName },
    update: { groupId, groupName },
  });
  await logAudit({
    action: "XERO_CATEGORY_GROUP_SET",
    category: "xero",
    memberId: actorMemberId,
    entityType: "SubscriptionCategory",
    entityId: category.id,
    details: JSON.stringify({
      subscriptionCategoryId: category.id,
      groupId,
      groupName,
      previousGroupId: previous?.groupId ?? null,
    }),
  });
  return { ok: true };
}
