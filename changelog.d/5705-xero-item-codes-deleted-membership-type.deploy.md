## Who

operator

## What to do

Before or during the deploy, and before its migration runs, take a copy of the hut-fee item codes the upgrade deletes if the club wants one; this step is optional.

The upgrade deletes every Xero hut-fee item code that belongs to a membership type that no longer exists (one deleted, or merged into another, before this release). Nothing else is deleted, and live membership types keep their own item codes. The deleted rows are not kept anywhere, so a copy has to be taken first. This query lists them; save its output:

```sql
SELECT * FROM "XeroItemCodeMapping" m
WHERE m."membershipTypeId" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "MembershipType" t WHERE t."id" = m."membershipTypeId");
```

## How to check it worked

The saved copy holds one row per item code the query listed, and the same query run once the upgrade is serving returns no rows.
