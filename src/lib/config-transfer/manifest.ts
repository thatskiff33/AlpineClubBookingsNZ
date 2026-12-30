import { z } from "zod";

// Configuration Export & Import ("config transfer") bundle manifest.
// See docs/config-transfer/decisions/ADR-001-interchange-format-and-identity-strategy.md.
//
// The bundle is a portable, database-id-free interchange for a club's
// configuration, content, and lodge setup. This module defines only the
// manifest shape + format version; it is pure (no DB, no node APIs) so both the
// server engine and tests can import it freely.

/**
 * Bundle format version. Bump the MAJOR meaning of this when the on-disk shape
 * changes incompatibly; the importer accepts only the exact version it
 * understands (ADR-001 "version tolerance").
 *
 * v2 (#2187): the `club-theme` entity dropped to the three seed columns
 * (`brandGold`/`brandDeep`/`brandSafety`). A v1 bundle still carries the four
 * former brand columns and is NOT translated (D19) — the importer rejects any
 * `formatVersion < 2` outright rather than silently discarding those columns.
 *
 * v3 (#2363): adds the destructive `booking-policies` replace-set category.
 * A v2 reader neither recognises that category nor knows that an omitted row
 * means DELETE, so this is an incompatible capability boundary. This repo's
 * existing exact-version import contract rejects both older and newer bundles;
 * operators re-export from the current app instead of silently losing policy.
 *
 * v4 (#2364): the `booking-policies` category gained a SECOND required file,
 * `booking-policies/adult-member-hosting.csv`. Both directions are unsafe, which
 * is why the number moves rather than the file being made optional. A v3 bundle
 * lacks the file, so a v4 reader would have to guess whether an absent file
 * means "clear every hosting policy" or "leave them alone" — and a v3 reader
 * handed a v4 bundle is worse: it would silently ignore the file while reporting
 * that it had replaced the club's complete booking-policy set, leaving the
 * source and target quietly disagreeing about a rule that governs who may bring
 * guests. Re-exporting from the current app costs an operator one click.
 *
 * STILL v4 (ALP-1269): `booking-policies/waitlist-minimum-stay.csv` joined that
 * category as an OPTIONAL file, so bundles clubs already hold still import. An
 * absent file means "leave them alone" and the preview says so, as lodge
 * capacity (#3407) and the hut-leader ticks (#3819) did. The cost is that an
 * app from before it ignores the file, and that app has no such setting to
 * apply it to.
 */
export const CONFIG_TRANSFER_FORMAT_VERSION = 4;

/**
 * Top-level categories a bundle can carry. Order is the dependency-safe apply
 * order (lodge config before things that reference it); see ADR-002 §apply.
 */
export const CONFIG_TRANSFER_CATEGORIES = [
  "site-content",
  "club-settings",
  "lodge-config",
  "booking-policies",
  "committee",
  "induction",
  "membership-fees",
  "xero-config",
] as const;

export type ConfigTransferCategory =
  (typeof CONFIG_TRANSFER_CATEGORIES)[number];

export const configTransferCategorySchema = z.enum(CONFIG_TRANSFER_CATEGORIES);

/**
 * One file inside the zip, with an integrity checksum.
 *
 * These entries are ADVISORY: the bundle is intended to be hand-editable, so a
 * mismatch between a file's bytes and its declared sha256/rowCount is surfaced
 * as a dry-run warning, not a hard rejection. The importer reads the files that
 * are actually present (files-first) and uses this list only to flag drift and
 * to offer a "reseal" that regenerates the manifest. See ADR-001 "hand-edit".
 */
export const manifestFileSchema = z.object({
  /** Path within the zip, e.g. "site-content/pages.csv" or "media/<hash>.png". */
  path: z.string().min(1).max(512),
  category: configTransferCategorySchema,
  /** Row count for tabular/document files; null for binary media. Advisory. */
  rowCount: z.number().int().nonnegative().nullable(),
  /** Lowercase hex SHA-256 of the file's bytes. Advisory (warn, not reject). */
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const configTransferManifestSchema = z.object({
  formatVersion: z.number().int().positive(),
  /** ISO-8601, stamped by the app at export time. */
  generatedAt: z.string().min(1),
  app: z.object({
    /** Exporting app version (package.json version). */
    version: z.string().min(1),
    /** Prisma migration head at export time, for skew diagnostics. Nullable. */
    prismaMigration: z.string().nullable(),
  }),
  // NB: the source Xero org (tenant) id is NOT here — it lives in
  // xero-config/source.json (a sealed, category-local file) so it only exists
  // when the Xero category is exported and is covered by the file checksum.
  // See ADR-002 "Xero provenance".
  /** Categories actually present in this bundle. */
  includedCategories: z.array(configTransferCategorySchema),
  /** Every non-manifest file in the zip, for validation + integrity. */
  files: z.array(manifestFileSchema),
  /**
   * Transparency flag: true if the exporting admin opted in to include lodge
   * door codes (physical-access info). Default export carries none. ADR-002.
   */
  doorCodesIncluded: z.boolean(),
});

export type ConfigTransferManifest = z.infer<
  typeof configTransferManifestSchema
>;

/** The manifest's own filename within the zip. */
export const CONFIG_TRANSFER_MANIFEST_PATH = "manifest.json";
