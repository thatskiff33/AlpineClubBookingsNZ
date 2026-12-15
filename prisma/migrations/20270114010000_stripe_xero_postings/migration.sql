-- #4997 (interim Stripe fee and payout poster, after Ledger M8): the poster's
-- switch and its insert-only posting record. Expand-only. The deployed old code
-- never reads these tables. No seed row: no row means the poster is off.
-- StripeXeroPosting is insert-only; its unique key is the enqueue claim.

CREATE TYPE "StripeXeroPostingKind" AS ENUM ('FEE', 'PAYOUT', 'PAYOUT_RETURN');

CREATE TABLE "StripeXeroPostingSettings" (
  "id" TEXT NOT NULL DEFAULT 'default',
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "postFrom" DATE,
  "stripeContactId" TEXT,
  "updatedByMemberId" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StripeXeroPostingSettings_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "StripeXeroPosting" (
  "id" TEXT NOT NULL,
  "kind" "StripeXeroPostingKind" NOT NULL,
  "stripeId" TEXT NOT NULL,
  "payoutId" TEXT,
  "amountCents" INTEGER NOT NULL,
  "stripeDate" DATE NOT NULL,
  "operationId" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "StripeXeroPosting_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "StripeXeroPosting_kind_stripeId_key" ON "StripeXeroPosting"("kind", "stripeId");
CREATE INDEX "StripeXeroPosting_payoutId_idx" ON "StripeXeroPosting"("payoutId");

-- Least-privilege installs (#4453): default privileges give the application
-- UPDATE and DELETE on every new table. Narrow the posting record THIS file
-- created, for every grantee but the owner, naming no role. The settings row
-- stays ordinary: it is switched on and off. On a single-role install this
-- revokes nothing.
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT DISTINCT c.oid::regclass AS rel,
      CASE WHEN acl.grantee = 0 THEN 'PUBLIC' ELSE quote_ident(pg_catalog.pg_get_userbyid(acl.grantee)) END AS grantee
    FROM pg_catalog.pg_class c
    CROSS JOIN LATERAL pg_catalog.aclexplode(c.relacl) AS acl
    WHERE c.relnamespace = 'public'::regnamespace
      AND c.relname = 'StripeXeroPosting'
      AND acl.grantee <> c.relowner
      AND acl.privilege_type IN ('UPDATE', 'DELETE', 'TRUNCATE', 'TRIGGER', 'REFERENCES')
  LOOP
    EXECUTE format('REVOKE UPDATE, DELETE, TRUNCATE, TRIGGER, REFERENCES ON TABLE %s FROM %s', target.rel, target.grantee);
  END LOOP;
END
$$;
