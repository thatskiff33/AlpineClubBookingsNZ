import type { DataMigrationVerification } from "./types";

/**
 * The interim Stripe fee and payout poster (#4997) narrows only its new, empty,
 * insert-only posting record. `StripeXeroPostingSettings`, created by the same
 * file, keeps every right: the switch is turned on and off. Tables an earlier
 * migration created keep theirs.
 */

const ROLE = "dmv_4997_app";
const POSTING = "StripeXeroPosting";
const right = (grantee: string, table: string, privilege: string) =>
  `has_table_privilege(${grantee}, '"${table}"', '${privilege}')`;

const verification: DataMigrationVerification = {
  migration: "20270114010000_stripe_xero_postings",
  intent:
    "Add the empty insert-only StripeXeroPosting table and the StripeXeroPostingSettings singleton, and narrow only the posting table, for every grantee but its owner and without naming a role, to rights that cannot change a row: SELECT and INSERT survive, UPDATE, DELETE, TRUNCATE, TRIGGER and REFERENCES do not. The settings table keeps UPDATE and DELETE. No other table's grants and no existing row change.",
  executionMode: "case_transaction",
  idempotentReRun: false,
  cases: [
    {
      name: "a least-privilege install whose default privileges give the application full table rights",
      seed: `
        CREATE ROLE ${ROLE} NOLOGIN;
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE, TRIGGER, REFERENCES ON TABLES TO ${ROLE};
        ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT TRUNCATE, TRIGGER, REFERENCES ON TABLES TO PUBLIC;
        GRANT SELECT, INSERT, UPDATE, DELETE ON "StripePayout" TO ${ROLE};
      `,
      expectations: [
        {
          claim: "the application role keeps SELECT and INSERT, and loses UPDATE, DELETE, TRIGGER and REFERENCES, on the posting table",
          sql: `SELECT ${right(`'${ROLE}'`, POSTING, "SELECT")} AS "select", ${right(`'${ROLE}'`, POSTING, "INSERT")} AS "insert",
              ${right(`'${ROLE}'`, POSTING, "UPDATE")} AS "update", ${right(`'${ROLE}'`, POSTING, "DELETE")} AS "delete",
              ${right(`'${ROLE}'`, POSTING, "TRIGGER")} AS "trigger", ${right(`'${ROLE}'`, POSTING, "REFERENCES")} AS "references"`,
          rows: [{ select: true, insert: true, update: false, delete: false, trigger: false, references: false }],
        },
        {
          claim: "PUBLIC keeps no right on the posting table that could change a row",
          sql: `SELECT count(*)::int AS "publicChangeRights"
            FROM aclexplode((SELECT relacl FROM pg_class WHERE oid = to_regclass('public."${POSTING}"'))) AS acl
            WHERE acl.grantee = 0 AND acl.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES')`,
          rows: [{ publicChangeRights: 0 }],
        },
        {
          claim: "the owner's own grant on the posting table still carries UPDATE and DELETE",
          sql: `SELECT count(*)::int AS "ownerEntriesWithChangeRights"
            FROM pg_class c
            WHERE c.oid = to_regclass('public."${POSTING}"')
              AND EXISTS (SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee = c.relowner AND acl.privilege_type = 'UPDATE')
              AND EXISTS (SELECT 1 FROM aclexplode(c.relacl) acl WHERE acl.grantee = c.relowner AND acl.privilege_type = 'DELETE')`,
          rows: [{ ownerEntriesWithChangeRights: 1 }],
        },
        {
          claim: "StripeXeroPostingSettings, created by the same file, keeps the application's UPDATE and DELETE and PUBLIC's TRUNCATE",
          sql: `SELECT ${right(`'${ROLE}'`, "StripeXeroPostingSettings", "UPDATE")} AS "update", ${right(`'${ROLE}'`, "StripeXeroPostingSettings", "DELETE")} AS "delete",
              ${right("'public'", "StripeXeroPostingSettings", "TRUNCATE")} AS "publicTruncate"`,
          rows: [{ update: true, delete: true, publicTruncate: true }],
        },
        {
          claim: "a table an earlier migration created keeps the application's UPDATE and DELETE",
          sql: `SELECT ${right(`'${ROLE}'`, "StripePayout", "UPDATE")} AS "update",
              ${right(`'${ROLE}'`, "StripePayout", "DELETE")} AS "delete"`,
          rows: [{ update: true, delete: true }],
        },
      ],
    },
  ],
  mutants: [
    {
      name: "the narrowing block revokes nothing",
      harm: "Every least-privilege deploy stops at the post-migrate grants check, and until provisioning runs again the application could rewrite or delete the posting record a second enqueue is refused by.",
      find: "EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE %s FROM %s', target.rel, target.grantee);",
      replace: "NULL;",
    },
    {
      name: "the narrowing block reaches every table in the schema",
      harm: "The draining colour, and any install whose application connects as a non-owner role, loses UPDATE and DELETE on tables it writes mid-deploy.",
      find: "      AND c.relname = 'StripeXeroPosting'\n",
      replace: "",
    },
    {
      name: "the narrowing block also narrows the settings table",
      harm: "Turning the poster on or off is refused on a least-privilege install.",
      find: "      AND c.relname = 'StripeXeroPosting'\n",
      replace: "      AND c.relname IN ('StripeXeroPosting', 'StripeXeroPostingSettings')\n",
    },
    {
      name: "the narrowing block revokes from the owner too",
      harm: "The migration role loses rights over its own table, which later migrations and provisioning rely on.",
      find: "      AND acl.grantee <> c.relowner\n",
      replace: "",
    },
    {
      name: "the narrowing block leaves PUBLIC alone",
      harm: "A right granted to PUBLIC reaches every role, the application's included, so the posting record stays changeable.",
      find: "WHERE c.relnamespace = 'public'::regnamespace",
      replace: "WHERE c.relnamespace = 'public'::regnamespace AND acl.grantee <> 0",
    },
  ],
};

export default verification;
