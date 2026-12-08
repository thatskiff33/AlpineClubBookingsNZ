-- #5476 (ALP-731): Xero contact grouping by subscription category. One new
-- table mapping a subscription category to an existing Xero contact group,
-- unique per category, cascading when the category is deleted, indexed by
-- group. Expand only: no existing table changes, no DML, and the deployed code
-- never names the table.

-- CreateTable
CREATE TABLE "XeroSubscriptionCategoryGroup" (
    "id" TEXT NOT NULL,
    "subscriptionCategoryId" TEXT NOT NULL,
    "groupId" TEXT NOT NULL,
    "groupName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "XeroSubscriptionCategoryGroup_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "XeroSubscriptionCategoryGroup_subscriptionCategoryId_key" ON "XeroSubscriptionCategoryGroup"("subscriptionCategoryId");

-- CreateIndex
CREATE INDEX "XeroSubscriptionCategoryGroup_groupId_idx" ON "XeroSubscriptionCategoryGroup"("groupId");

-- AddForeignKey
ALTER TABLE "XeroSubscriptionCategoryGroup" ADD CONSTRAINT "XeroSubscriptionCategoryGroup_subscriptionCategoryId_fkey" FOREIGN KEY ("subscriptionCategoryId") REFERENCES "SubscriptionCategory"("id") ON DELETE CASCADE ON UPDATE CASCADE;
