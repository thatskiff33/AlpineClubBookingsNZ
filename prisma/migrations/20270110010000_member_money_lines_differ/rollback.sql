-- PostgreSQL cannot drop one enum label. An unused label can stay in place.
-- Keep all writers stopped while checking whether the previous runtime can read the data.
-- If rows exist, do not rewrite immutable manifests. Roll forward with the new runtime
-- or restore the verified pre-migration backup before restarting the old runtime.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "MemberMoneyExportManifest" WHERE reason::text = 'LINES_DIFFER') THEN
    RAISE EXCEPTION 'Cannot restart the old runtime: roll forward or restore the pre-migration backup';
  END IF;
END $$;
