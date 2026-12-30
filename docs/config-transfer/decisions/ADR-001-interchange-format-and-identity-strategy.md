# ADR-001: Interchange Format and Identity Strategy (implemented)

## Status

**Implemented.** Delivered by the config-transfer M1 and M2 milestones: the
bundle format core (manifest, zip codec, entity registry), the tolerant CSV
codec, and the export orchestrator. Feature issue:
hoppers99/AlpineClubBookingsNZ#22.

Implementation: `src/lib/config-transfer/manifest.ts`,
`src/lib/config-transfer/bundle.ts`, `src/lib/config-transfer/registry.ts`,
`src/lib/config-transfer/csv.ts`, `src/lib/config-transfer/export.ts`, and the
four routes under `src/app/api/admin/config-transfer/`. Reference:
[Configuration Export & Import](../README.md).

The header said "Proposed … to be Accepted with the first implementing PR" long
after that PR landed, so two accepted decisions read as provisional and invited
somebody to reopen a settled question. #2720 corrected the status only — nothing
in the decision below is reopened or changed.

## Context

Clubs need to move configuration, site content, and lodge setup between
instances (test → production, snapshot → restore, fresh-install bootstrap)
without hand-reconfiguring. A raw `pg_dump` cannot serve this: it is
ID-coupled (cuid foreign keys collide across instances), version-brittle
(any schema drift fails the restore), all-or-nothing, and carries every row
including member PII. The existing precedent for the right shape is the
admin member CSV export/import (`src/lib/member-csv-import.ts`): natural-key
matching (email), tolerant column mapping, upsert semantics.

A key-constraint audit of `prisma/schema.prisma` (2026-07-08) showed the
in-scope entities split into two tiers: those with DB-enforced natural keys
and those with **no enforced uniqueness at all** (Season, BookingPeriod,
MinimumStayPolicy, ChoreTemplate, InductionChecklistTemplate/Section/Item,
XeroContactGroupRule, CommitteeMember — whose only unique column is
nullable). Any identity strategy must not *assume* natural keys that the
schema does not enforce.

## Decision

### Bundle shape

One `.zip` file, deliberately hand-editable (extract → edit → re-zip):

- `manifest.json` — format version, exporting app version and Prisma
  migration head, generatedAt, the included categories, and per-file row counts
  + SHA-256 checksums. The manifest is **envelope metadata only**; category
  data (including the source Xero org id, now in `xero-config/source.json`)
  lives in the category files so it is covered by the file checksums and only
  present when that category is exported.
- **CSV** files for flat tabular entities (rooms, beds, rate rows, committee
  roles, mappings…).
- **JSON** files for singletons and structured "document" entities (module
  settings, theme, a page's fields, a `lodge.json` descriptor, an induction
  template with its nested sections/items).
- **Per-lodge folders** — `lodge-config/lodges/<slug>/` groups one lodge's
  `lodge.json` + its rooms/beds/seasons/rates/instructions/chore-templates
  CSVs, so the lodge is implied by the folder (not a CSV column) and a whole
  lodge is a self-contained, hand-curatable unit. The authoritative slug is
  `lodge.json`'s `slug`; the folder name is just a container.
- `media/` — image bytes referenced by content, with a mapping file
  (original id → bundle filename) used for reference rewriting on import.

Committee scope: only `CommitteeRole` definitions transfer. The legacy
standalone `CommitteeMember` directory is a migration aid, not ongoing config,
so it is out; member-linked `CommitteeAssignment`s are out because members are
out of scope entirely.

### Identity: natural keys only, two tiers

No database ids appear in the bundle. Foreign keys are expressed through the
parent's natural key (a bed row carries its lodge slug + room name).

- **Key-strong entities** (DB-enforced unique constraints) match silently:
  PageContent (`path`/`slug`), SiteContent (`key`), Lodge (`slug`),
  LodgeRoom (`[lodgeId, name]`), LodgeBed (`[roomId, name]`),
  LodgeInstruction (`[lodgeId, key]`), CancellationPolicy
  (`[lodgeId, daysBeforeStay]`), SeasonRate (`[seasonId, ageTier, isMember]`),
  AgeTierSetting (`tier`), EmailTemplateOverride (`templateName`),
  BookingMessageOverride (`messageKey`), CommitteeRole (`key`),
  XeroAccountMapping (`key`), XeroItemCodeMapping (composite uniques),
  AgeTierXeroAcceptedContactGroup (`groupId`), and the `id = "default"`
  settings singletons.
- **Key-weak entities** (no enforced unique) are exported as **document
  entities** and matched by candidate fields (name, date range, lodge scope):
  Season, BookingPeriod, ChoreTemplate,
  InductionChecklistTemplate (with sections/items nested in its document),
  XeroContactGroupRule, CommitteeMember. A confident candidate match
  upserts; anything ambiguous is deferred to the interactive resolution step
  (ADR-002) — the importer never guesses.

  `MinimumStayPolicy` remains key-weak in the database but is the reviewed
  exception to candidate matching (#2363): its complete replace-set uses exact
  `(scope, name)` identity, with `scope` encoded as `club-wide` or
  `lodge:<slug>`. Duplicate identities in either the bundle or target block the
  whole policy plan rather than opening a match picker or guessing.

Renames are handled by the interactive matcher (the user can point an
apparently-new row at an existing one); no separate stable alias identifier
is introduced unless practice shows it is needed.

### Media / images

Page HTML embeds images as `/api/images/<MediaImage id>` — the one place DB
ids leak into content. On export, referenced `MediaImage` rows' bytes are
bundled under `media/`; on import they are recreated and the references in
page HTML are **rewritten to the new ids** in the same transaction as the
page upsert. Idempotency without a schema change: candidate-match existing
images by `(filename, byteSize)` then byte-compare before creating.
Per-image size stays capped by `MAX_MEDIA_IMAGE_BYTES` (2 MB); the bundle
upload is streamed and capped (~50 MB for the MVP).

### Version tolerance

Ordinary import categories map by column/field name: missing columns take
defaults, and unknown columns are ignored with a warning surfaced in the plan.
The minimum-stay replace-set file is deliberately stricter: because omission
means deletion, `booking-policies/minimum-stay.csv` requires its exact ordered
header and any empty, malformed, missing, extra, or reordered schema blocks the
entire policy plan. Only a valid header-only file means "clear this set".

The same strictness covers `booking-policies/adult-member-hosting.csv` (#2364),
the second file in that category, for the same reason. The third,
`booking-policies/waitlist-minimum-stay.csv` (ALP-1269), is as strict when it is
present but may be absent: absent means "not carried", the target keeps its
answers, and the preview says so. A missing file therefore deletes nothing, so
adding it raised no version.

The manifest version is an exact capability boundary, not a semver range:
`readBundle` accepts only `formatVersion === CONFIG_TRANSFER_FORMAT_VERSION`.
Version 3 introduces the destructive minimum-stay replace-set category and
version 4 adds the adult-member hosting file to it, so v3-into-v2, v2-into-v3,
v4-into-v3 and v3-into-v4 are all refused with a clear re-export message. That
keeps an old reader from overlooking deletions — or from ignoring a file it does
not know while reporting a complete replacement — and a new reader from
interpreting an old bundle as a complete policy set.

### Category layout (per the feature issue)

Site content & appearance; club-wide settings; lodge configuration (lodges,
rooms, beds, per-lodge settings, seasons + rates, policies incl. club-default
rows, instructions, chore templates); committee (roles + legacy standalone
`CommitteeMember` only — the member-linked `CommitteeAssignment` style is
excluded so a transfer supports rather than fights the migration between the
two coexisting committee styles); induction checklist templates; Xero
configuration mappings (one category, stamped with the source tenant id).

Excluded permanently: members, transactional data, secrets, auth/role
fields, member-linked config, promos, Xero connection/runtime state,
SiteBanner. `Lodge.doorCode` / `EmailMessageSetting.doorCode` are excluded
by default and exported only on explicit opt-in (see ADR-002 Security
Considerations).

## Consequences

- Bundles survive instance moves and small version drift; hand-edits are
  possible and therefore the importer must treat every bundle as untrusted
  input (ADR-002).
- The two-tier identity model concentrates almost all matching complexity on
  seven key-weak entities, and makes the silent path provably safe (backed by
  real DB constraints).
- Document-style export of key-weak parents means child collections have no
  independent identity in the bundle; child reconciliation strategy (replace
  vs upsert-by-name) must respect external FKs — e.g. `ChoreAssignment →
  ChoreTemplate` is `onDelete: Restrict`, so children referenced by live rows
  are never deleted (verified per entity during implementation).
- Rewriting image references means imported page HTML differs from the
  bundle bytes — round-trip tests must compare semantically (references
  resolved), not byte-for-byte.

## Security Considerations

- No secrets, credentials, tokens, or member data can ever enter a bundle;
  the export serialisers operate off explicit per-entity field allowlists,
  never `SELECT *` shapes.
- `updatedByMemberId`-style audit columns are dropped on export and set to
  the importing admin on import.
- Door codes are physical-access information: excluded by default, opt-in
  export only, flagged in the export UI.
- The manifest's checksums + row counts are **advisory**, not authentication:
  because bundles are meant to be hand-edited, a checksum/row-count/file-set
  mismatch is surfaced as a dry-run warning (never a hard reject), and the
  import reads the files actually present (files-first). A "reseal" action
  regenerates the manifest after edits. Bundles are untrusted regardless and
  fully validated + sanitised on import; only structural/safety problems (not a
  zip, missing/invalid manifest, unsupported format version, size/count caps, unsafe
  entry paths) are hard-refused (ADR-002).
