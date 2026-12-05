import type { DataMigrationVerification } from "./types";

// Every row this fixture seeds carries a `dmv5628-` id, so the queries below
// never see a row an earlier migration put there.
const MAPPING_ROWS = `
  SELECT "id", "membershipTypeId"
  FROM "XeroItemCodeMapping"
  WHERE "id" LIKE 'dmv5628-%'
  ORDER BY "id"
`;

const MEMBERSHIP_TYPE_KEY = `
  SELECT c."conname", c."confdeltype"::text AS "onDelete", c."convalidated" AS "validated"
  FROM pg_constraint c
  WHERE c."conrelid" = '"XeroItemCodeMapping"'::regclass
    AND c."confrelid" = '"MembershipType"'::regclass
    AND c."contype" = 'f'
`;

const TYPES_AND_MAPPINGS = `
  INSERT INTO "MembershipType" ("id", "key", "name", "updatedAt")
  VALUES ('dmv5628-type-kept', 'DMV5628_KEPT', 'Kept type', TIMESTAMP '2026-07-01'),
         ('dmv5628-type-later', 'DMV5628_LATER', 'Type deleted after the migration', TIMESTAMP '2026-07-01');
  INSERT INTO "XeroItemCodeMapping" ("id", "category", "membershipTypeId", "seasonType", "ageTier", "entranceFeeCategory", "itemCode", "updatedAt")
  VALUES ('dmv5628-kept-adult', 'HUT_FEE', 'dmv5628-type-kept', 'WINTER', 'ADULT', NULL, 'HUT-KEPT-A', TIMESTAMP '2026-07-01'),
         ('dmv5628-kept-flat', 'HUT_FEE', 'dmv5628-type-kept', 'SUMMER', NULL, NULL, 'HUT-KEPT', TIMESTAMP '2026-07-01'),
         ('dmv5628-later-adult', 'HUT_FEE', 'dmv5628-type-later', 'WINTER', 'ADULT', NULL, 'HUT-LATER-A', TIMESTAMP '2026-07-01'),
         ('dmv5628-later-flat', 'HUT_FEE', 'dmv5628-type-later', 'SUMMER', NULL, NULL, 'HUT-LATER', TIMESTAMP '2026-07-01'),
         ('dmv5628-joining', 'JOINING_FEE', NULL, NULL, NULL, 'FAMILY', 'JOIN-FAMILY', TIMESTAMP '2026-07-01'),
         ('dmv5628-deleted-adult', 'HUT_FEE', 'dmv5628-type-deleted', 'WINTER', 'ADULT', NULL, 'HUT-KEPT-A', TIMESTAMP '2026-07-01'),
         ('dmv5628-deleted-flat', 'HUT_FEE', 'dmv5628-type-deleted', 'SUMMER', NULL, NULL, 'HUT-GONE', TIMESTAMP '2026-07-01'),
         ('dmv5628-merged-child', 'HUT_FEE', 'dmv5628-type-merged', 'WINTER', 'CHILD', NULL, NULL, TIMESTAMP '2026-07-01');
`;

const verification: DataMigrationVerification = {
  migration: "20270109010000_xero_item_code_mapping_membership_type_fk",
  intent:
    "Delete the hut-fee item-code rows a deleted or merged membership type left behind, keep every other row, and key the rest to their type so they are deleted with it.",
  // The file is one explicit BEGIN/COMMIT transaction, so it runs byte-for-byte.
  executionMode: "isolated_database",
  // ADD CONSTRAINT cannot run twice.
  idempotentReRun: false,
  cases: [
    {
      name: "A club that deleted one type and merged another, leaving their item codes behind",
      seed: TYPES_AND_MAPPINGS,
      expectations: [
        {
          claim:
            "Only the rows of types that no longer exist are deleted; live types' rows and the joining-fee row stay",
          sql: MAPPING_ROWS,
          rows: [
            { id: "dmv5628-joining", membershipTypeId: null },
            { id: "dmv5628-kept-adult", membershipTypeId: "dmv5628-type-kept" },
            { id: "dmv5628-kept-flat", membershipTypeId: "dmv5628-type-kept" },
            { id: "dmv5628-later-adult", membershipTypeId: "dmv5628-type-later" },
            { id: "dmv5628-later-flat", membershipTypeId: "dmv5628-type-later" },
          ],
        },
        {
          claim: "The membership-type key exists, is validated, and cascades on delete",
          sql: MEMBERSHIP_TYPE_KEY,
          rows: [
            {
              conname: "XeroItemCodeMapping_membershipTypeId_fkey",
              onDelete: "c",
              validated: true,
            },
          ],
        },
      ],
    },
    {
      name: "The same club deletes another type once the key exists",
      seed: TYPES_AND_MAPPINGS,
      afterMigration: `DELETE FROM "MembershipType" WHERE "id" = 'dmv5628-type-later';`,
      expectations: [
        {
          claim:
            "The database deletes the type's rows with it, and nobody else's",
          sql: MAPPING_ROWS,
          rows: [
            { id: "dmv5628-joining", membershipTypeId: null },
            { id: "dmv5628-kept-adult", membershipTypeId: "dmv5628-type-kept" },
            { id: "dmv5628-kept-flat", membershipTypeId: "dmv5628-type-kept" },
          ],
        },
      ],
    },
  ],
  mutants: [
    {
      name: "Delete every keyed row, not only the orphaned ones",
      harm: "Every club loses all its hut-fee item codes on deploy, and its hut-fee invoice lines stop carrying an item.",
      find: `
  AND NOT EXISTS (
    SELECT 1 FROM "MembershipType" AS membership_type
    WHERE membership_type."id" = mapping."membershipTypeId"
  )`,
      replace: "",
    },
    {
      name: "Treat a row with no membership type as orphaned",
      harm: "Every joining-fee item code is deleted, because a joining-fee row never names a membership type.",
      find: `WHERE mapping."membershipTypeId" IS NOT NULL
  AND NOT EXISTS (`,
      replace: `WHERE NOT EXISTS (`,
    },
    {
      name: "Clear the type on delete instead of deleting the row",
      harm: "A deleted type's rows stay behind as hut-fee rows that belong to no type, which nothing can show or remove.",
      find: `ON DELETE CASCADE ON UPDATE CASCADE`,
      replace: `ON DELETE SET NULL ON UPDATE CASCADE`,
    },
  ],
};
export default verification;
